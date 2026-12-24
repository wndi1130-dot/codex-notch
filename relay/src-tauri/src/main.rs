// Release builds run without a console window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use relay_core::alert::{Alert, AlertPrefs};
use relay_core::claude_worker::busy_accounts_live;
use relay_core::engine::{Engine, Paths};
use relay_core::pro::{self, ProWindowConfig};
use relay_core::probe::{Proc, ProcessProbe, SystemProbe};
use relay_core::state::{RelayState, Vendor};
use relay_core::worker_admin::{self, WorkerHome};
use std::collections::{HashMap, VecDeque};
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

#[cfg(windows)]
mod recovery;

const TICK: Duration = Duration::from_millis(1000);
const STATE_EVENT: &str = "relay://state";
const HOTKEY_EVENT: &str = "relay://hotkey";

/// Keep only the latest snapshot. A collapsed window never needs its JSON.
#[derive(Default, Clone)]
struct Latest {
    snapshot: Arc<Mutex<Option<Arc<RelayState>>>>,
    collapsed: Arc<AtomicBool>,
}

#[derive(Default)]
struct RefreshPending {
    /// `Some(None)` = all vendors, `Some(Some(v))` = one vendor.
    vendor: Option<Option<Vendor>>,
    /// Immediate Pro window reload after UI edit (P2-07).
    pro: bool,
}

/// Pending manual usage or Pro window refresh.
#[derive(Default, Clone)]
struct Refresh(Arc<Mutex<RefreshPending>>);

/// Persisted UI/backend settings (`%LOCALAPPDATA%\relay\ui-settings.json`).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct HostSettings {
    #[serde(default)]
    alert: AlertPrefs,
    #[serde(default = "default_true")]
    hotkey_enabled: bool,
    #[serde(default = "default_hotkey")]
    hotkey: String,
}

fn default_true() -> bool {
    true
}
fn default_hotkey() -> String {
    "Ctrl+Alt+R".into()
}

impl Default for HostSettings {
    fn default() -> Self {
        Self { alert: AlertPrefs::default(), hotkey_enabled: true, hotkey: default_hotkey() }
    }
}

#[derive(Clone)]
struct SettingsState(Arc<Mutex<HostSettings>>);

impl SettingsState {
    fn load() -> Self {
        let s = Paths::system()
            .and_then(|p| std::fs::read(p.data_dir.join("ui-settings.json")).ok())
            .and_then(|b| serde_json::from_slice::<HostSettings>(&b).ok())
            .unwrap_or_default();
        Self(Arc::new(Mutex::new(s)))
    }
    fn save(&self) {
        if let (Some(p), Ok(g)) = (Paths::system(), self.0.lock()) {
            if let Ok(bytes) = serde_json::to_vec_pretty(&*g) {
                let _ = relay_core::files::write_atomic(&p.data_dir.join("ui-settings.json"), &bytes);
            }
        }
    }
}

/// Active login consoles keyed by account name: `(pid, created_ms)` (VSM #03).
#[derive(Default, Clone)]
struct ActiveLogins(Arc<Mutex<HashMap<String, (u32, i64)>>>);

impl ActiveLogins {
    /// Drops exited or PID-reused entries and returns currently active login account names.
    fn prune_and_list(&self) -> Vec<String> {
        let Ok(mut map) = self.0.lock() else { return Vec::new() };
        if map.is_empty() {
            return Vec::new();
        }
        let snap = (map.len() > 4).then(|| SystemProbe.snapshot()).flatten();
        let probe: &dyn ProcessProbe = match &snap {
            Some(s) => s,
            None => &SystemProbe,
        };
        map.retain(|_, &mut (pid, created)| match probe.probe(pid) {
            Proc::Alive { created_ms } => (created_ms - created).abs() <= 5_000,
            Proc::Dead => false,
            Proc::Unknown => true,
        });
        map.keys().cloned().collect()
    }

    fn record(&self, name: &str, pid: u32) {
        let created = match SystemProbe.probe(pid) {
            Proc::Alive { created_ms } => created_ms,
            _ => relay_core::time::now_ms(),
        };
        if let Ok(mut map) = self.0.lock() {
            map.insert(name.to_string(), (pid, created));
        }
    }

    fn is_active(&self, name: &str) -> bool {
        self.prune_and_list().iter().any(|n| n == name)
    }
}

struct HotkeyRequest {
    enabled: bool,
    hotkey: String,
    reply: std::sync::mpsc::SyncSender<Result<(), String>>,
}

/// Handle to signal the Win32 bridge thread with serialized per-request hotkey updates (P1-07).
#[derive(Default, Clone)]
struct BridgeSignal {
    tid: Arc<Mutex<Option<u32>>>,
    queue: Arc<Mutex<VecDeque<HotkeyRequest>>>,
}

#[tauri::command(async)]
fn latest_state(latest: tauri::State<'_, Latest>) -> Result<tauri::ipc::Response, String> {
    let snapshot = latest.snapshot.lock().map_err(|e| e.to_string())?.clone();
    let json = serde_json::to_string(&snapshot.as_deref()).map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(tauri::ipc::InvokeResponseBody::Json(json)))
}

fn user_home() -> Result<PathBuf, String> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from).ok_or_else(|| "사용자 폴더를 찾지 못했어요".to_string())
}

fn login_script(home: &Path) -> PathBuf {
    home.join(".ai-harness").join("tools").join("claude-worker-rs").join("scripts").join("login.ps1")
}

/// Direct, uncapped busy-account check from real jobs + worker sessions + active logins (VSM #01/#03).
fn busy_accounts_real(home: &WorkerHome, logins: &ActiveLogins) -> Result<(Vec<String>, Vec<String>), String> {
    let mut busy = busy_accounts_live(&home.root, relay_core::time::now_ms(), &SystemProbe)?;
    let logging_in = logins.prune_and_list();
    busy.extend(logging_in.iter().cloned());
    busy.sort();
    busy.dedup();
    Ok((busy, logging_in))
}

fn open_login(home: &Path, name: &str, status_only: bool) -> Result<u32, String> {
    let script = login_script(home);
    if !script.is_file() {
        return Err(format!("로그인 스크립트가 없어요: {}", script.display()));
    }
    let (program, args) = worker_admin::login_command(&script, name, status_only);
    #[cfg(windows)]
    {
        worker_admin::open_console(&program, &args).map_err(|e| format!("PowerShell 창을 띄우지 못했어요: {e}"))
    }
    #[cfg(not(windows))]
    {
        let _ = (program, args);
        Err("Windows 에서만 돼요".into())
    }
}

#[tauri::command(async)]
fn workers_list(logins: tauri::State<'_, ActiveLogins>) -> Result<String, String> {
    let home = WorkerHome::system(&user_home()?);
    let rows = worker_admin::list_accounts(&home).map_err(|e| e.to_string())?;
    let status = busy_accounts_real(&home, &logins);
    let status_unknown = status.is_err();
    let (busy, logging_in) = status.unwrap_or_default();
    let suggest = worker_admin::suggest_name(&rows);
    let backups = worker_admin::list_backups(&home);
    let accounts: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            let mut v = serde_json::to_value(r).unwrap_or_default();
            v["busy"] = (status_unknown || busy.contains(&r.name)).into();
            v["status_unknown"] = status_unknown.into();
            v["logging_in"] = logging_in.contains(&r.name).into();
            v
        })
        .collect();
    Ok(serde_json::json!({ "accounts": accounts, "suggest": suggest, "backups": backups }).to_string())
}

#[tauri::command]
fn worker_add(name: String, logins: tauri::State<'_, ActiveLogins>) -> Result<String, String> {
    let user = user_home()?;
    let home = WorkerHome::system(&user);
    let name = name.trim().to_string();
    worker_admin::add_account(&home, &name, relay_core::time::now_ms()).map_err(|e| e.to_string())?;
    match open_login(&user, &name, false) {
        Ok(pid) => {
            logins.record(&name, pid);
            Ok(format!("{name} 을(를) 추가했어요 · PowerShell 로그인 창을 띄웠어요. 브라우저가 열리면 {name} 으로 쓸 Claude 계정(구글 로그인)으로 들어가세요"))
        }
        Err(e) => Ok(format!("{name} 을(를) 추가했지만 로그인 창은 못 띄웠어요({e}) · 「로그인」 버튼으로 다시 해 보세요")),
    }
}

#[tauri::command]
fn worker_remove(name: String, expected: Vec<String>, logins: tauri::State<'_, ActiveLogins>) -> Result<String, String> {
    let home = WorkerHome::system(&user_home()?);
    let (busy, _) = busy_accounts_real(&home, &logins)?;
    #[cfg(windows)]
    let recycle = |p: &Path| worker_admin::recycle(p);
    #[cfg(not(windows))]
    let recycle = |_: &Path| Err(std::io::Error::other("Windows 에서만 휴지통으로 보낼 수 있어요"));
    let report = worker_admin::remove_account_checked(&home, &name, &busy, relay_core::time::now_ms(), &recycle, Some(&expected)).map_err(|e| e.to_string())?;
    let mut msg = format!("{} 을(를) 목록에서 뺐어요", report.removed);
    if let Some(next) = &report.new_default {
        msg.push_str(&format!(" · 기본 계정: {next}"));
    }
    if !report.recycled.is_empty() {
        msg.push_str(&format!(" · 휴지통 {}개", report.recycled.len()));
    }
    if !report.left.is_empty() {
        msg.push_str(&format!(" · 그대로 둔 것: {}", report.left.join(" / ")));
    }
    Ok(msg)
}

#[tauri::command]
fn worker_dispatch(name: String, action: String, expected: Vec<String>) -> Result<String, String> {
    let home = WorkerHome::system(&user_home()?);
    worker_admin::change_dispatch(&home, &name, &action, &expected, relay_core::time::now_ms()).map_err(|e| e.to_string())?;
    Ok(format!("{name} · 다음 작업부터 적용됩니다"))
}

#[tauri::command]
fn worker_set_default(name: String) -> Result<String, String> {
    let home = WorkerHome::system(&user_home()?);
    worker_admin::set_default_account(&home, &name, relay_core::time::now_ms()).map_err(|e| e.to_string())?;
    Ok(format!("「{name}」을 기본 워커 계정으로 바꿨어요"))
}

#[tauri::command]
fn worker_set_max_running(name: String, max_running: u64) -> Result<String, String> {
    let home = WorkerHome::system(&user_home()?);
    worker_admin::update_max_running(&home, &name, max_running, relay_core::time::now_ms()).map_err(|e| e.to_string())?;
    Ok(format!("「{name}」 동시 실행 상한을 {max_running}개로 바꿨어요"))
}

#[tauri::command]
fn worker_reset_auth(name: String, logins: tauri::State<'_, ActiveLogins>) -> Result<String, String> {
    let user = user_home()?;
    let home = WorkerHome::system(&user);
    let (busy, _) = busy_accounts_real(&home, &logins)?;
    #[cfg(windows)]
    let recycle = |p: &Path| worker_admin::recycle(p);
    #[cfg(not(windows))]
    let recycle = |_: &Path| Err(std::io::Error::other("Windows 에서만 휴지통으로 보낼 수 있어요"));
    let report = worker_admin::reset_account_auth(&home, &name, &busy, &recycle).map_err(|e| e.to_string())?;
    // P1-05: do not launch a fresh login console if the existing auth folder could not be cleared.
    if !report.folder_cleared {
        return Err(format!(
            "「{}」 기존 인증 폴더를 비우지 못해 새 로그인을 열지 않았어요: {}",
            report.account,
            report.left.join(" / ")
        ));
    }
    let mut msg = format!("「{}」 인증 폴더를 초기화했어요(휴지통 {}개)", report.account, report.recycled.len());
    if !report.left.is_empty() {
        msg.push_str(&format!(" · 그대로 둔 것: {}", report.left.join(" / ")));
    }
    match open_login(&user, &name, false) {
        Ok(pid) => {
            logins.record(&name, pid);
            msg.push_str(" · 새 로그인 창을 띄웠어요");
        }
        Err(e) => msg.push_str(&format!(" · 로그인 창 열기 실패({e})")),
    }
    Ok(msg)
}

#[tauri::command]
fn worker_forget_limits(name: String) -> Result<String, String> {
    let home = WorkerHome::system(&user_home()?);
    #[cfg(windows)]
    let recycle = |p: &Path| worker_admin::recycle(p);
    #[cfg(not(windows))]
    let recycle = |_: &Path| Err(std::io::Error::other("Windows 에서만 휴지통으로 보낼 수 있어요"));
    let report = worker_admin::forget_limits(&home, &name, &recycle).map_err(|e| e.to_string())?;
    // P2-12: distinguish clean empty, full failure, and partial failure honestly.
    if report.recycled.is_empty() && !report.left.is_empty() {
        return Err(format!("「{name}」 한도 캐시를 비우지 못했어요: {}", report.left.join(" / ")));
    }
    if report.recycled.is_empty() {
        Ok(format!("「{name}」에 지울 한도 기록이 없어요"))
    } else if report.left.is_empty() {
        Ok(format!("「{name}」 한도 캐시를 비웠어요(휴지통 {}개)", report.recycled.len()))
    } else {
        Ok(format!("「{name}」 한도 캐시 일부만 비웠어요(휴지통 {}개 · 남은 것: {})", report.recycled.len(), report.left.join(" / ")))
    }
}

#[tauri::command]
fn worker_restore_backup(file_name: String, logins: tauri::State<'_, ActiveLogins>) -> Result<String, String> {
    if !logins.prune_and_list().is_empty() {
        return Err("로그인 창이 열려 있는 동안에는 설정 백업을 복원할 수 없어요".into());
    }
    let home = WorkerHome::system(&user_home()?);
    worker_admin::restore_backup(&home, &file_name, relay_core::time::now_ms()).map_err(|e| e.to_string())?;
    Ok(format!("백업 {file_name} 으로 설정을 복원했어요"))
}

#[tauri::command]
fn worker_login(name: String, status: bool, logins: tauri::State<'_, ActiveLogins>) -> Result<String, String> {
    let user = user_home()?;
    let rows = worker_admin::list_accounts(&WorkerHome::system(&user)).map_err(|e| e.to_string())?;
    if !rows.iter().any(|r| r.name == name) {
        return Err(format!("{name} 은(는) 클로드 워커 목록에 없어요"));
    }
    if !status && logins.is_active(&name) {
        return Err(format!("「{name}」 로그인 창이 이미 열려 있어요. 그 창을 닫은 뒤 다시 시도해 주세요"));
    }
    let pid = open_login(&user, &name, status)?;
    if !status {
        logins.record(&name, pid);
    }
    Ok(if status { format!("{name} 로그인 상태를 PowerShell 창에서 확인하고 있어요(1~2분)") } else { format!("{name} 로그인 창을 띄웠어요 · 브라우저에서 구글로 로그인하세요") })
}

#[tauri::command]
fn refresh_usage(vendor: Option<String>, refresh: tauri::State<'_, Refresh>) -> Result<String, String> {
    let parsed = match vendor.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None | Some("all") => None,
        Some("claude") => Some(Vendor::Claude),
        Some("openai") => Some(Vendor::Openai),
        Some("google") | Some("agy") => Some(Vendor::Google),
        Some(other) => return Err(format!("알 수 없는 공급자예요: {other}")),
    };
    if let Ok(mut g) = refresh.0.lock() {
        g.vendor = Some(parsed);
    }
    Ok(match parsed {
        None => "모든 사용량을 지금 다시 확인하고 있어요 · 안티그래비티는 1~2분 걸려요".into(),
        Some(Vendor::Claude) => "Claude 사용량을 다시 확인하고 있어요".into(),
        Some(Vendor::Openai) => "OpenAI(Codex) 사용량을 다시 확인하고 있어요".into(),
        Some(Vendor::Google) => "안티그래비티 사용량을 다시 확인하고 있어요(1~2분)".into(),
    })
}

#[tauri::command(async)]
fn pro_config_get() -> Result<Option<ProWindowConfig>, String> {
    let paths = Paths::system().ok_or("사용자 폴더를 찾지 못했어요")?;
    Ok(pro::read_config(&paths.harness_root))
}

#[tauri::command]
fn pro_config_save(cap: u32, reset_at: i64, period_days: f64, plan: Option<String>, refresh: tauri::State<'_, Refresh>) -> Result<String, String> {
    let paths = Paths::system().ok_or("사용자 폴더를 찾지 못했어요")?;
    let cfg = ProWindowConfig { cap, reset_at, period_days, caps_by_plan: HashMap::new() };
    pro::save_config(&paths.harness_root, &cfg, plan.as_deref())?;
    if let Ok(mut g) = refresh.0.lock() {
        // P2-07: immediately invalidate ProCounter on the next engine tick.
        g.pro = true;
    }
    Ok(format!("웹 Pro 주간 한도를 {cap}회(주기 {period_days}일)로 저장했어요"))
}

#[tauri::command(async)]
fn host_settings_get(settings: tauri::State<'_, SettingsState>) -> Result<serde_json::Value, String> {
    let s = settings.0.lock().map_err(|_| "설정을 읽지 못했어요")?.clone();
    let autostart = {
        #[cfg(windows)]
        {
            win::autostart_get()
        }
        #[cfg(not(windows))]
        {
            false
        }
    };
    Ok(serde_json::json!({
        "alert": s.alert,
        "hotkey_enabled": s.hotkey_enabled,
        "hotkey": s.hotkey,
        "autostart": autostart,
    }))
}

#[tauri::command]
fn alert_prefs_set(prefs: AlertPrefs, settings: tauri::State<'_, SettingsState>) -> Result<(), String> {
    {
        let mut g = settings.0.lock().map_err(|_| "설정을 저장하지 못했어요")?;
        g.alert = prefs;
    }
    settings.save();
    Ok(())
}

#[tauri::command]
fn test_chime() {
    chime();
}

#[tauri::command]
fn autostart_set(enabled: bool) -> Result<String, String> {
    #[cfg(windows)]
    {
        win::autostart_set(enabled)?;
        Ok(if enabled { "Windows 로그인 시 Relay가 자동으로 켜지도록 등록했어요".into() } else { "Windows 자동 시작 등록을 해제했어요".into() })
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err("Windows 에서만 지원해요".into())
    }
}

#[tauri::command(async)]
fn hotkey_set(enabled: bool, hotkey: String, settings: tauri::State<'_, SettingsState>, bridge: tauri::State<'_, BridgeSignal>) -> Result<String, String> {
    #[cfg(windows)]
    {
        if enabled && win::parse_hotkey(&hotkey).is_none() {
            return Err(format!("지원하지 않는 단축키예요: {hotkey}"));
        }
        let tid = bridge.tid.lock().ok().and_then(|g| *g).ok_or_else(|| "단축키 브리지 스레드가 준비되지 않았어요".to_string())?;
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        {
            let mut q = bridge.queue.lock().map_err(|_| "단축키 요청 큐를 잠그지 못했어요")?;
            q.push_back(HotkeyRequest { enabled, hotkey: hotkey.clone(), reply: tx });
        }
        if !win::signal_hotkey_reload(tid) {
            return Err("단축키 스레드에 변경 신호를 전달하지 못했어요".into());
        }
        // P1-07: require explicit confirmation from the Win32 thread before saving or reporting success.
        match rx.recv_timeout(Duration::from_millis(1500)) {
            Ok(Ok(())) => {
                {
                    let mut g = settings.0.lock().map_err(|_| "설정을 저장하지 못했어요")?;
                    g.hotkey_enabled = enabled;
                    g.hotkey = hotkey.clone();
                }
                settings.save();
                Ok(if enabled { format!("글로벌 단축키를 {hotkey} 로 설정했어요") } else { "글로벌 단축키를 껐어요".into() })
            }
            Ok(Err(e)) => Err(e),
            Err(_) => Err("단축키 적용 응답이 시간 초과되었어요 · 기존 단축키를 유지합니다".into()),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (enabled, hotkey, settings, bridge);
        Err("Windows 에서만 지원해요".into())
    }
}

static LAST_TRIM: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();

/// Returns unused working-set pages of Relay and its WebView2 children back to Windows when folded (P3-05 monotonic throttle).
#[tauri::command]
fn trim_memory() {
    #[cfg(windows)]
    {
        let m = LAST_TRIM.get_or_init(|| Mutex::new(None));
        if let Ok(mut g) = m.lock() {
            if g.is_some_and(|prev| prev.elapsed() < Duration::from_secs(10)) {
                return;
            }
            *g = Some(Instant::now());
        }
        std::thread::spawn(win::trim_process_tree);
    }
}

/// Whether the drawing processes were last told that the panel is open.
#[cfg(windows)]
static DRAWS_FIRST: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
fn resize(window: WebviewWindow, width: f64, height: f64, collapsed: bool, latest: tauri::State<'_, Latest>) -> Result<Option<u64>, String> {
    #[cfg(windows)]
    {
        let open = !collapsed && height > 120.0;
        if DRAWS_FIRST.swap(open, Ordering::AcqRel) != open {
            std::thread::spawn(move || win::draw_first(open));
        }
    }
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let mut w = (width.clamp(48.0, 1400.0) * scale).round() as i32;
    let mut h = (height.clamp(8.0, 900.0) * scale).round() as i32;
    if let Ok(Some(m)) = window.primary_monitor() {
        let area = m.work_area();
        w = w.min(area.size.width as i32);
        h = h.min(area.size.height as i32);
    }
    window.set_size(PhysicalSize::new(w as u32, h as u32)).map_err(|e| e.to_string())?;
    place_at_top(&window);
    keep_tool_window(&window);
    // A state may have arrived between the restore read and the native resize.
    if latest.collapsed.swap(collapsed, Ordering::AcqRel) && !collapsed {
        return Ok(latest.snapshot.lock().ok().and_then(|s| s.as_ref().map(|s| s.seq)));
    }
    Ok(None)
}

fn keep_tool_window(window: &WebviewWindow) {
    #[cfg(windows)]
    if let Ok(h) = window.hwnd() {
        win::make_tool_window(h.0);
    }
    #[cfg(not(windows))]
    let _ = window;
}

fn spawn_engine(app: tauri::AppHandle, latest: Latest, refresh: Refresh, settings: SettingsState) {
    let _ = std::thread::Builder::new().name("relay-engine".into()).spawn(move || {
        #[cfg(windows)]
        win::set_thread_eco_qos();
        let Some(_) = Paths::system() else { return };
        let make = || Engine::new(Paths::system().expect("checked above"), true);
        let mut engine = make();
        let mut alert = Alert::default();
        let mut last_seq: u64 = 0;
        loop {
            let started = Instant::now();
            let now = relay_core::time::now_ms();
            if let Ok(mut g) = refresh.0.lock() {
                if let Some(target) = g.vendor.take() {
                    match target {
                        None => engine.refresh_usage(),
                        Some(v) => engine.refresh_vendor(v),
                    }
                }
                if g.pro {
                    g.pro = false;
                    engine.refresh_pro();
                }
            }
            let round = std::panic::catch_unwind(AssertUnwindSafe(|| engine.tick(now, &SystemProbe)));
            match round {
                Ok(Some(state)) => {
                    last_seq = last_seq.max(state.seq);
                    let ap = settings.0.lock().map(|g| g.alert.clone()).unwrap_or_default();
                    if alert.observe_all(&state.leads, &state.dispatches, &ap, now) {
                        chime();
                    }
                    if let Ok(mut current) = latest.snapshot.lock() {
                        *current = Some(Arc::new(state));
                        drop(current);
                        if !latest.collapsed.load(Ordering::Acquire) {
                            let _ = app.emit(STATE_EVENT, ());
                        }
                    }
                }
                Ok(None) => {}
                Err(_) => {
                    // Dropping `engine` terminates active probe jobs via `Probes::drop` before rebuilding (VSM #07),
                    // and `set_min_seq` keeps state_seq strictly increasing so UI never stalls (P1-08).
                    drop(engine);
                    engine = make();
                    engine.set_min_seq(last_seq);
                }
            }
            std::thread::sleep(TICK.saturating_sub(started.elapsed()));
        }
    });
}

fn chime() {
    #[cfg(windows)]
    win::play_chime();
}

#[cfg(windows)]
mod win {
    use super::{SettingsState, recovery};
    use relay_core::probe::{ProcessProbe, SystemProbe};
    use std::collections::{HashMap, VecDeque};
    use std::os::windows::ffi::OsStrExt;
    use std::sync::atomic::{AtomicIsize, Ordering};

    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HWND};
    use windows_sys::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_MEMORY, SND_NODEFAULT};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW,
        HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_WRITE, REG_SZ,
    };
    use windows_sys::Win32::System::Threading::{
        CreateMutexW, GetCurrentProcess, GetCurrentThread, GetCurrentThreadId, OpenProcess, SetProcessWorkingSetSize,
        ProcessPowerThrottling, SetPriorityClass, SetProcessInformation, SetThreadInformation, ThreadPowerThrottling,
        ABOVE_NORMAL_PRIORITY_CLASS, NORMAL_PRIORITY_CLASS, PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        PROCESS_POWER_THROTTLING_EXECUTION_SPEED, PROCESS_POWER_THROTTLING_STATE, PROCESS_SET_INFORMATION, PROCESS_SET_QUOTA,
        THREAD_POWER_THROTTLING_CURRENT_VERSION,
        THREAD_POWER_THROTTLING_EXECUTION_SPEED, THREAD_POWER_THROTTLING_STATE,
    };
    use windows_sys::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey, MOD_ALT, MOD_CONTROL, MOD_NOREPEAT, MOD_SHIFT};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        KillTimer, SetTimer, WM_TIMER, GetMessageW, GetWindow, GetWindowLongPtrW, IsWindowVisible, PeekMessageW, PostThreadMessageW,
        SetWindowLongPtrW, SetWindowPos, EVENT_SYSTEM_FOREGROUND, GWL_EXSTYLE, GW_HWNDPREV, HWND_NOTOPMOST,
        HWND_TOPMOST, MSG, PM_NOREMOVE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, WINEVENT_OUTOFCONTEXT, WM_APP,
        WM_HOTKEY, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
    };

    static CHIME: &[u8] = include_bytes!("../sounds/chime.wav");
    static MAIN_HWND: AtomicIsize = AtomicIsize::new(0);
    const HOTKEY_ID: i32 = 1;
    const WM_RELOAD_HOTKEY: u32 = WM_APP + 11;
    const WM_RENDERER: u32 = WM_APP + 12;

    #[derive(Default)]
    pub struct ProbeTimer(usize);
    impl ProbeTimer {
        pub fn arm(&mut self) {
            self.cancel();
            self.0 = unsafe { SetTimer(std::ptr::null_mut(), 0, 5000, None) };
        }
        pub fn cancel(&mut self) {
            if self.0 != 0 {
                unsafe { KillTimer(std::ptr::null_mut(), self.0); }
                self.0 = 0;
            }
        }
    }
    impl Drop for ProbeTimer {
        fn drop(&mut self) { self.cancel(); }
    }

    pub fn signal_renderer(tid: u32, hung: bool) {
        unsafe { PostThreadMessageW(tid, WM_RENDERER, usize::from(hung), 0); }
    }

    pub fn play_chime() {
        unsafe {
            PlaySoundW(CHIME.as_ptr().cast(), std::ptr::null_mut(), SND_MEMORY | SND_ASYNC | SND_NODEFAULT);
        }
    }

    pub fn first_instance() -> bool {
        let name: Vec<u16> = "Local\\relay-dev.wndi1.relay".encode_utf16().chain(Some(0)).collect();
        unsafe {
            let h = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
            !h.is_null() && GetLastError() != ERROR_ALREADY_EXISTS
        }
    }

    /// Places the background engine thread on efficiency cores (EcoQoS). Its priority stays normal: on a full
    /// machine a lower one kept it from reading anything for minutes.
    pub fn set_thread_eco_qos() {
        let eco = THREAD_POWER_THROTTLING_STATE {
            Version: THREAD_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: THREAD_POWER_THROTTLING_EXECUTION_SPEED,
            StateMask: THREAD_POWER_THROTTLING_EXECUTION_SPEED,
        };
        unsafe {
            SetThreadInformation(
                GetCurrentThread(),
                ThreadPowerThrottling,
                &eco as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<THREAD_POWER_THROTTLING_STATE>() as u32,
            );
        }
    }

    /// While the panel is open, the processes that draw it go ahead of ordinary work: the window is
    /// drawn on the CPU, and on a busy machine it otherwise waits its turn for every picture. Windows
    /// also slows down programs without the keyboard focus, which Relay never takes.
    pub fn draw_first(open: bool) {
        let power = PROCESS_POWER_THROTTLING_STATE {
            Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            ControlMask: if open { PROCESS_POWER_THROTTLING_EXECUTION_SPEED } else { 0 },
            StateMask: 0,
        };
        let set = |h| unsafe {
            SetPriorityClass(h, if open { ABOVE_NORMAL_PRIORITY_CLASS } else { NORMAL_PRIORITY_CLASS });
            SetProcessInformation(
                h,
                ProcessPowerThrottling,
                &power as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
            );
        };
        set(unsafe { GetCurrentProcess() });
        for pid in descendants() {
            unsafe {
                let h = OpenProcess(PROCESS_SET_INFORMATION, 0, pid);
                if !h.is_null() {
                    set(h);
                    CloseHandle(h);
                }
            }
        }
    }

    /// Trims unused working-set pages of Relay and its descendant WebView2 processes.
    pub fn trim_process_tree() {
        unsafe {
            SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);
        }
        for pid in descendants() {
            unsafe {
                let h = OpenProcess(PROCESS_SET_QUOTA, 0, pid);
                if !h.is_null() {
                    SetProcessWorkingSetSize(h, usize::MAX, usize::MAX);
                    CloseHandle(h);
                }
            }
        }
    }

    /// The WebView2 processes of this window, children of children included.
    fn descendants() -> Vec<u32> {
        let Some(snap) = SystemProbe.snapshot() else { return Vec::new() };
        let parents = snap.parents();
        let mut children_of: HashMap<u32, Vec<u32>> = HashMap::new();
        for (pid, ppid) in parents {
            children_of.entry(ppid).or_default().push(pid);
        }
        let mut q = VecDeque::new();
        let mut visited = std::collections::HashSet::new();
        let me = std::process::id();
        visited.insert(me);
        q.push_back(me);
        while let Some(cur) = q.pop_front() {
            if let Some(kids) = children_of.get(&cur) {
                for &kid in kids {
                    if visited.insert(kid) {
                        q.push_back(kid);
                    }
                }
            }
        }
        visited.remove(&me);
        visited.into_iter().collect()
    }

    pub fn raise_topmost(hwnd: isize) {
        if hwnd == 0 {
            return;
        }
        let hwnd = hwnd as HWND;
        unsafe {
            if !slipped(hwnd) {
                return;
            }
            let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
            SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, flags);
            SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, flags);
        }
    }

    unsafe fn slipped(hwnd: HWND) -> bool {
        let topmost = |h| GetWindowLongPtrW(h, GWL_EXSTYLE) & WS_EX_TOPMOST as isize != 0;
        if !topmost(hwnd) {
            return true;
        }
        let mut above = GetWindow(hwnd, GW_HWNDPREV);
        while !above.is_null() {
            if IsWindowVisible(above) != 0 && !topmost(above) {
                return true;
            }
            above = GetWindow(above, GW_HWNDPREV);
        }
        false
    }

    pub fn make_tool_window(hwnd: *mut core::ffi::c_void) {
        unsafe {
            let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, (ex | WS_EX_TOOLWINDOW as isize) & !(WS_EX_APPWINDOW as isize));
        }
    }

    pub fn parse_hotkey(spec: &str) -> Option<(u32, u32)> {
        let mut mods = MOD_NOREPEAT;
        let mut vk = 0u32;
        for part in spec.split('+').map(str::trim) {
            match part.to_ascii_lowercase().as_str() {
                "ctrl" | "control" => mods |= MOD_CONTROL,
                "alt" => mods |= MOD_ALT,
                "shift" => mods |= MOD_SHIFT,
                "space" => vk = 0x20,
                "`" | "backquote" => vk = 0xC0,
                s if s.len() == 1 => {
                    let b = s.as_bytes()[0].to_ascii_uppercase();
                    if b.is_ascii_alphanumeric() {
                        vk = b as u32;
                    } else {
                        return None;
                    }
                }
                _ => return None,
            }
        }
        (mods != MOD_NOREPEAT && vk != 0).then_some((mods, vk))
    }

    unsafe extern "system" fn on_foreground(
        _hook: HWINEVENTHOOK,
        _event: u32,
        _hwnd: HWND,
        _id_object: i32,
        _id_child: i32,
        _event_thread: u32,
        _event_time: u32,
    ) {
        raise_topmost(MAIN_HWND.load(Ordering::Relaxed));
    }

    fn apply_hotkey_pair(cur: &mut Option<(u32, u32)>, enabled: bool, spec: &str) -> Result<(), String> {
        let next = if enabled {
            Some(parse_hotkey(spec).ok_or_else(|| format!("지원하지 않는 단축키예요: {spec}"))?)
        } else {
            None
        };
        if *cur == next {
            return Ok(());
        }
        let prev = *cur;
        unsafe {
            if prev.is_some() {
                UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID);
            }
            if let Some((mods, vk)) = next {
                if RegisterHotKey(std::ptr::null_mut(), HOTKEY_ID, mods, vk) == 0 {
                    // Atomically restore the previous hotkey on registration conflict (P1-07).
                    if let Some((pm, pvk)) = prev {
                        let _ = RegisterHotKey(std::ptr::null_mut(), HOTKEY_ID, pm, pvk);
                    }
                    return Err(format!("다른 프로그램이 이미 {spec} 단축키를 쓰고 있어요 · 다른 조합을 골라 주세요"));
                }
            }
        }
        *cur = next;
        Ok(())
    }

    pub fn signal_hotkey_reload(tid: u32) -> bool {
        unsafe { PostThreadMessageW(tid, WM_RELOAD_HOTKEY, 0, 0) != 0 }
    }

    /// Event-driven Win32 thread: replaces the 1s topmost polling loop with `SetWinEventHook`
    /// (0% CPU when idle, <1ms reaction) and handles the global toggle hotkey (`RegisterHotKey`).
    pub fn spawn_win32_bridge(hwnd: isize, app: tauri::AppHandle, settings: SettingsState, signal: super::BridgeSignal) {
        MAIN_HWND.store(hwnd, Ordering::Relaxed);
        let _ = std::thread::Builder::new().name("relay-win32".into()).spawn(move || {
            let mut msg: MSG = unsafe { std::mem::zeroed() };
            // Force message-queue creation before publishing `tid` so `PostThreadMessageW` never races.
            unsafe {
                PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_NOREMOVE);
            }
            let tid = unsafe { GetCurrentThreadId() };
            if let Ok(mut g) = signal.tid.lock() {
                *g = Some(tid);
            }
            let hook = unsafe { SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, std::ptr::null_mut(), Some(on_foreground), 0, 0, WINEVENT_OUTOFCONTEXT) };
            let mut active_hk: Option<(u32, u32)> = None;
            if let Ok(g) = settings.0.lock() {
                let _ = apply_hotkey_pair(&mut active_hk, g.hotkey_enabled, &g.hotkey);
            }
            let mut timer = ProbeTimer::default();
            while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
                if msg.message == WM_HOTKEY && msg.wParam as i32 == HOTKEY_ID {
                    recovery::handle(&app, recovery::Input::Hotkey, &mut timer);
                } else if msg.message == WM_RENDERER {
                    recovery::handle(&app, if msg.wParam == 0 { recovery::Input::Exit } else { recovery::Input::Hung }, &mut timer);
                } else if msg.message == WM_TIMER && timer.0 != 0 && msg.wParam == timer.0 {
                    timer.cancel();
                    recovery::handle(&app, recovery::Input::Deadline, &mut timer);
                } else if msg.message == WM_RELOAD_HOTKEY {
                    loop {
                        let req = signal.queue.lock().ok().and_then(|mut q| q.pop_front());
                        let Some(req) = req else { break };
                        let res = apply_hotkey_pair(&mut active_hk, req.enabled, &req.hotkey);
                        let _ = req.reply.send(res);
                    }
                }
            }
            unsafe {
                UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID);
                if !hook.is_null() {
                    UnhookWinEvent(hook);
                }
            }
        });
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    /// RAII wrapper ensuring `HKEY` is always closed even on early `?` returns (P2-11).
    struct RegKey(HKEY);
    impl Drop for RegKey {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    RegCloseKey(self.0);
                }
            }
        }
    }

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const RUN_NAME: &str = "Relay";

    pub fn autostart_get() -> bool {
        let sub = wide(RUN_KEY);
        let name = wide(RUN_NAME);
        let mut hkey: HKEY = std::ptr::null_mut();
        unsafe {
            if RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, KEY_READ, &mut hkey) != 0 {
                return false;
            }
            let _guard = RegKey(hkey);
            let mut ty = 0u32;
            let mut len = 0u32;
            RegQueryValueExW(hkey, name.as_ptr(), std::ptr::null_mut(), &mut ty, std::ptr::null_mut(), &mut len) == 0 && len > 2
        }
    }

    pub fn autostart_set(enabled: bool) -> Result<(), String> {
        let sub = wide(RUN_KEY);
        let name = wide(RUN_NAME);
        let mut hkey: HKEY = std::ptr::null_mut();
        unsafe {
            let rc = RegCreateKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, std::ptr::null(), 0, KEY_WRITE, std::ptr::null(), &mut hkey, std::ptr::null_mut());
            if rc != 0 {
                return Err(format!("레지스트리를 열지 못했어요 (code {rc})"));
            }
            let _guard = RegKey(hkey);
            if enabled {
                let exe = std::env::current_exe().map_err(|e| format!("실행 파일 경로를 읽지 못했어요: {e}"))?;
                let val_str = format!("\"{}\"", exe.display());
                let val: Vec<u16> = std::ffi::OsStr::new(&val_str).encode_wide().chain(Some(0)).collect();
                let rc2 = RegSetValueExW(hkey, name.as_ptr(), 0, REG_SZ, val.as_ptr() as *const u8, (val.len() * 2) as u32);
                if rc2 == 0 { Ok(()) } else { Err(format!("자동 시작 등록 실패 (code {rc2})")) }
            } else {
                let rc2 = RegDeleteValueW(hkey, name.as_ptr());
                // ERROR_FILE_NOT_FOUND (2) means already removed.
                if rc2 == 0 || rc2 == 2 { Ok(()) } else { Err(format!("자동 시작 해제 실패 (code {rc2})")) }
            }
        }
    }
}

fn place_at_top(window: &WebviewWindow) {
    if let (Ok(Some(m)), Ok(size)) = (window.primary_monitor(), window.outer_size()) {
        let area = m.work_area();
        let x = area.position.x + (area.size.width as i32 - size.width as i32) / 2;
        let _ = window.set_position(PhysicalPosition::new(x, area.position.y));
    }
}

fn main() {
    #[cfg(windows)]
    if !win::first_instance() {
        return;
    }
    let latest = Latest::default();
    let refresh = Refresh::default();
    let settings = SettingsState::load();
    let logins = ActiveLogins::default();
    let bridge = BridgeSignal::default();

    tauri::Builder::default()
        .manage(latest.clone())
        .manage(refresh.clone())
        .manage(settings.clone())
        .manage(logins.clone())
        .manage(bridge.clone())
        .invoke_handler(tauri::generate_handler![
            #[cfg(windows)]
            recovery::ui_ready,
            latest_state,
            resize,
            trim_memory,
            workers_list,
            worker_add,
            worker_remove,
            worker_dispatch,
            worker_set_default,
            worker_set_max_running,
            worker_reset_auth,
            worker_forget_limits,
            worker_restore_backup,
            worker_login,
            refresh_usage,
            pro_config_get,
            pro_config_save,
            host_settings_get,
            alert_prefs_set,
            test_chime,
            autostart_set,
            hotkey_set,
        ])
        .setup(move |app| {
            if let Some(window) = app.get_webview_window("main") {
                keep_tool_window(&window);
                place_at_top(&window);
                #[cfg(windows)]
                recovery::install(&window, bridge.clone())?;
                let _ = window.show();
                keep_tool_window(&window);
                #[cfg(windows)]
                if let Ok(h) = window.hwnd() {
                    win::spawn_win32_bridge(h.0 as isize, app.handle().clone(), settings.clone(), bridge.clone());
                }
            }
            spawn_engine(app.handle().clone(), latest.clone(), refresh.clone(), settings.clone());
            // Initial working-set trim once startup settles.
            #[cfg(windows)]
            std::thread::spawn(|| {
                std::thread::sleep(Duration::from_secs(5));
                win::trim_process_tree();
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("Relay failed to start");
}
