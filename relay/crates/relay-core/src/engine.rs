//! Puts every source together into one `RelayState`, once per tick.
//!
//! The window only ever sees what `tick` returns. Rules kept here:
//! - Account changes are watched every tick; a change hides the old numbers at once.
//! - Coming back from sleep or a clock change asks for fresh numbers instead of trusting old ones.
//! - A state goes out only when something changed, plus a heartbeat so the window can tell
//!   "quiet" from "the core stopped".

use crate::aistudio::{AisReader, AisUsage};
use crate::antigravity::{AgyRefKey, AgyWorkerRef, AntigravityReader};
use crate::claude::{ClaudeReader, CwLaunch};
use crate::claude_note::{ClaudeNoteReader, NoteReading, NOTE_STALE_MS};
use crate::claude_worker::{ClaudeWorkerScanner, CwScan};
use crate::codex::CodexReader;
use crate::files::{self, JsonRead, Stamp};
use crate::fleet::FleetReader;
use crate::gemini::{AgyLogin, AgyLoginWatch, GeminiReader, WebAccount};
use crate::harness::HarnessScanner;
use crate::pro::ProCounter;
use crate::probe::{AppLiveness, ProcessProbe, TickProbe};
use crate::probes::{ProbeResult, Probes};
use crate::state::*;
use crate::text::{norm_path, short};
use crate::time::SteadyClock;
use crate::usage::{self, UsageBook};
use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::Arc;

/// A gap this long between ticks means the PC slept or the clock moved.
const RESUME_GAP_MS: i64 = 60_000;
/// Even with no change, a state goes out this often.
pub const HEARTBEAT_MS: i64 = 15_000;
/// `~/.claude.json` is rewritten often; parse it at most this often.
const CFG_MIN_GAP_MS: i64 = 3_000;
const CACHE_MIN_GAP_MS: i64 = 10_000;
/// The shared copy is rewritten at least this often, so readers can tell Relay is alive.
const SHARED_EVERY_MS: i64 = 30_000;
/// Finished worker runs stay on the map this long.
pub const WORKER_DONE_VISIBLE_MS: i64 = 30 * 60_000;
const MAX_DISPATCHES: usize = 60;
const SLOW_EVERY_MS: i64 = 3_000;
/// Account key for Gemini while no Antigravity run log has named the account (and the key older
/// caches carry). Once a log names it, the key is `agy:<hash>` (`gemini::agy_login_from_log`).
const GOOGLE_KEY: &str = "agy";
/// While another `agy` runs, the Antigravity usage read is put off by this much each time.
const AGY_YIELD_MS: i64 = 2 * 60_000;
/// `agy-limit-watch/usage-fallback.json` fresher than this lets Relay's slow `agy -p /usage` probe wait.
const AGY_FALLBACK_FRESH_MS: i64 = 10 * 60_000;
/// Claude Code's own usage cache younger than this makes the `/usage` probe unnecessary.
const CLAUDE_CACHE_FRESH_MS: i64 = 10 * 60_000;

pub struct Paths {
    pub home: PathBuf,
    pub harness_root: PathBuf,
    /// Relay's own folder (`%LOCALAPPDATA%\relay`): usage cache and the probes' working folder.
    pub data_dir: PathBuf,
}

impl Paths {
    pub fn system() -> Option<Paths> {
        let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)?;
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData").join("Local"));
        Some(Paths { harness_root: home.join(".ai-harness"), data_dir: local.join("relay"), home })
    }
    pub fn cache_path(&self) -> PathBuf {
        self.data_dir.join("usage-cache.json")
    }
    pub fn probe_dir(&self) -> PathBuf {
        self.data_dir.join("probe")
    }
    /// Copy for hooks run inside the Claude app, whose shells see `%LOCALAPPDATA%` through the
    /// app package's virtual copy and so never the real `usage-cache.json`. The home folder is not
    /// virtualized.
    pub fn shared_usage_path(&self) -> PathBuf {
        self.harness_root.join("state").join("relay").join("usage.json")
    }
    /// The web-Gemini Chrome's account as last seen, kept across restarts so web numbers read
    /// under another account stay hidden after a restart too.
    pub fn gemini_accounts_path(&self) -> PathBuf {
        self.data_dir.join("gemini-accounts.json")
    }
}

/// The lane Chrome's Google account (web Gemini, AI Studio) and since when.
#[derive(Debug, Clone, Default, PartialEq)]
struct WebIdentity {
    key: Option<String>,
    label: Option<String>,
    signed_out: bool,
    /// Web numbers read before this are another account's.
    since: i64,
    switched_at: Option<i64>,
}

impl WebIdentity {
    fn load(path: &std::path::Path) -> Self {
        match files::read_json(path) {
            JsonRead::Ok(v) => WebIdentity {
                key: v["web_key"].as_str().map(str::to_string),
                label: v["web_label"].as_str().map(str::to_string),
                signed_out: v["web_signed_out"].as_bool().unwrap_or(false),
                since: v["web_since"].as_i64().unwrap_or(0),
                switched_at: v["web_switched_at"].as_i64(),
            },
            _ => WebIdentity::default(),
        }
    }
    fn save(&self, path: &std::path::Path) {
        let v = serde_json::json!({"version": 1, "web_key": self.key, "web_label": self.label, "web_signed_out": self.signed_out, "web_since": self.since, "web_switched_at": self.switched_at});
        let _ = files::write_atomic(path, &serde_json::to_vec_pretty(&v).unwrap_or_default());
    }
}

/// (worker dispatches, remote COS out_paths, web Gemini dispatches, Antigravity quota stops, web Gemini windows).
type SlowRead = (Vec<Dispatch>, HashMap<String, String>, Vec<Dispatch>, Vec<(i64, UsageWindow)>, Vec<UsageWindow>);

pub struct Engine {
    paths: Paths,
    clock: SteadyClock,
    last_wall: i64,
    book: UsageBook,
    probes: Option<Probes>,
    claude: ClaudeReader,
    codex: CodexReader,
    antigravity: AntigravityReader,
    harness: HarnessScanner,
    gemini: GeminiReader,
    /// Last worker and Gemini read wrapped in Arc so non-slow ticks avoid cloning vectors.
    slow: Option<Arc<SlowRead>>,
    slow_at: i64,
    /// Last answer of the `agy` usage probe or `agy-cli` fallback: (when, windows).
    agy: Option<(i64, Vec<UsageWindow>)>,
    /// Latest observation timestamp for Antigravity-only usage (never bumped by web Gemini).
    agy_observed_at: i64,
    /// Latest successful full `agy -p /usage` probe timestamp (caps fallback deferral so secondary
    /// model-group windows such as `주간 · Claude·GPT` / `주간 · Argon` refresh at least hourly).
    agy_full_probe_at: i64,
    /// Size/time of `state/agy-limit-watch/usage-fallback.json` written by `agy-limit-watch` on `agy-cli`.
    agy_fallback_stamp: Option<Option<Stamp>>,
    /// Size/time of the Antigravity token ledger, appended by every consult and worker run.
    agy_ledger: Option<Option<Stamp>>,
    /// Last (time, windows) handed to the book for Google, so an unchanged picture is not re-saved.
    google_sent: Option<(i64, Vec<UsageWindow>)>,
    /// Who the Antigravity CLI runs as, from its own run logs.
    agy_login: AgyLoginWatch,
    agy_login_seen: Option<AgyLogin>,
    /// Wall time of the last Antigravity account change or sign-out: usage reads started before it
    /// and worker quota stops from before it are the old account's.
    google_switch_at: i64,
    /// Incremented whenever Antigravity account changes or signs out so late probes drop even across clock-back.
    google_gen: u64,
    web_id: WebIdentity,
    ais: AisReader,
    ais_now: Option<AisUsage>,
    channel_events: Vec<ChannelEvent>,
    /// Refresh request: `Some(None)` = all vendors, `Some(Some(v))` = single vendor.
    refresh_wanted: Option<Option<Vendor>>,
    /// Immediate Pro config recount requested after UI save (P2-07).
    pro_refresh_wanted: bool,
    /// Incremented whenever Claude account/login changes or logs out so late probe replies are dropped (P1-11).
    claude_gen: u64,
    /// Incremented whenever Codex `auth.json` changes so late probe replies are dropped (VSM #05).
    codex_gen: u64,
    /// Monotonic emission counter stamped into `RelayState::seq` (VSM #32).
    state_seq: u64,
    pro: ProCounter,
    /// Claude usage per model written down by a session from the desktop app's usage card.
    claude_note: ClaudeNoteReader,
    /// Its last reading, read with the slow reads.
    claude_note_now: Option<NoteReading>,
    /// Read time of the note reading the Claude column shows, while it shows one.
    claude_note_shown: Option<i64>,
    /// Last Pro count, read with the slow reads.
    pro_now: Option<ProCount>,
    /// The Codex account's `planType` from the last usage read; the Pro cap follows it.
    codex_plan: Option<String>,
    /// Whether any Codex program runs; looked up with the slow reads (a process list each time).
    codex_alive: Option<bool>,
    /// `Antigravity.exe` liveness and process generation; looked up with the slow reads when active.
    agy_app: Option<AppLiveness>,
    claude_cfg: Option<Stamp>,
    claude_cfg_read_at: i64,
    /// None until the first look; then the last seen size/time of `~/.codex/auth.json`.
    codex_auth: Option<Option<Stamp>>,
    /// Same for the terminal Claude login, `~/.claude/.credentials.json` (contents never read).
    claude_login: Option<Option<Stamp>>,
    probe_dir_norm: String,
    last_sig: Option<u64>,
    last_emit: i64,
    last_cache_write: i64,
    cache_failed: bool,
    last_shared_write: i64,
    /// Closed session id → its title (looked up once; a handful of ids at most).
    titles: HashMap<String, Option<String>>,
    /// claude-worker jobs and account usage (`~/.ai-harness/state/claude-worker`), read with the
    /// slow reads; the last read is kept.
    cw: ClaudeWorkerScanner,
    cw_now: Option<CwScan>,
    /// One session reader per claude-worker account: (account, config folder, reader).
    cw_readers: Vec<(String, PathBuf, ClaudeReader)>,
    /// Workers with records of their own: ds-fast (DeepSeek), OpenAI API, Dot, Vertex.
    fleet: FleetReader,
    fleet_events: Vec<ChannelEvent>,
}

/// A job counts as started by a session's shell call when it was created while that call ran
/// (`claude-worker run` prints the new id); this much slack on both sides for clock rounding.
const CW_LAUNCH_SLACK_MS: i64 = 10_000;

/// Names the session that started each claude-worker job, from job ids printed into a session's
/// transcript by a `claude-worker` call that was running when the job was created. A job mentioned
/// later (`list`, `wait`, `doctor`) does not count. Two sessions claiming one job: left unknown.
fn link_cw_jobs(dispatches: &mut [Dispatch], launches: &[CwLaunch]) {
    for d in dispatches.iter_mut().filter(|d| d.lane == Lane::ClaudeWorker && d.from_lead.is_none()) {
        let mut senders: Vec<&str> = launches
            .iter()
            .filter(|l| l.job == d.id && l.asked_at - CW_LAUNCH_SLACK_MS <= d.started_at && d.started_at <= l.answered_at + CW_LAUNCH_SLACK_MS)
            .map(|l| l.session.as_str())
            .collect();
        senders.sort_unstable();
        senders.dedup();
        if let [one] = senders.as_slice() {
            d.from_lead = Some(one.to_string());
            d.from_hint = None;
        }
    }
}

/// Slack between an Antigravity worker-launch command and the dispatch's recorded start time
/// (accounts for staggered `Start-Sleep`, SSH preflight, and package upload before receipt creation).
const AGY_LAUNCH_SLACK_MS: i64 = 180_000;

enum RefMatch {
    Unique(String),
    Ambiguous,
    Missing,
}

/// Links unattributed worker dispatches (codex-worker ops, remote/local COS runs, detach lanes)
/// back to the Antigravity session whose worker-launch command uniquely references their opId,
/// runId, or `--out` file path near the dispatch's start time.
/// Returns the set of dispatch IDs with an ambiguous reference so weaker `OutPath`/`cwd` heuristics
/// never override an ambiguous strong ID match (COS P2 #9).
fn link_agy_refs(dispatches: &mut [Dispatch], refs: &[AgyWorkerRef], out_paths: &HashMap<String, String>) -> HashSet<String> {
    let mut ambiguous = HashSet::new();
    if refs.is_empty() {
        return ambiguous;
    }
    let mut by_op: HashMap<&str, Vec<(&str, i64)>> = HashMap::new();
    let mut by_run: HashMap<&str, Vec<(&str, i64)>> = HashMap::new();
    let mut by_out: HashMap<&str, Vec<(&str, i64)>> = HashMap::new();
    for r in refs {
        match &r.key {
            AgyRefKey::OpId(id) => by_op.entry(id.as_str()).or_default().push((r.session_id.as_str(), r.at_ms)),
            AgyRefKey::RunId(id) => by_run.entry(id.as_str()).or_default().push((r.session_id.as_str(), r.at_ms)),
            AgyRefKey::OutPath(p) => by_out.entry(p.as_str()).or_default().push((r.session_id.as_str(), r.at_ms)),
        }
    }
    let lookup = |map: &HashMap<&str, Vec<(&str, i64)>>, key: &str, started_at: i64| -> RefMatch {
        let Some(hits) = map.get(key) else { return RefMatch::Missing };
        let mut sessions: Vec<&str> = hits
            .iter()
            .filter(|(_, at)| *at - AGY_LAUNCH_SLACK_MS <= started_at && started_at <= *at + AGY_LAUNCH_SLACK_MS)
            .map(|(s, _)| *s)
            .collect();
        sessions.sort_unstable();
        sessions.dedup();
        match sessions.as_slice() {
            [] => RefMatch::Missing,
            [one] => RefMatch::Unique((*one).to_string()),
            _ => RefMatch::Ambiguous,
        }
    };
    for d in dispatches.iter_mut().filter(|d| d.from_lead.is_none()) {
        let res = match lookup(&by_op, &d.id, d.started_at) {
            RefMatch::Missing => match d.id.split_once('/').map(|(_, run)| lookup(&by_run, run, d.started_at)).unwrap_or(RefMatch::Missing) {
                RefMatch::Missing => out_paths.get(&d.id).map(|p| lookup(&by_out, p, d.started_at)).unwrap_or(RefMatch::Missing),
                other => other,
            },
            other => other,
        };
        match res {
            RefMatch::Unique(sid) => {
                d.from_lead = Some(sid);
                d.from_hint = None;
            }
            RefMatch::Ambiguous => {
                ambiguous.insert(d.id.clone());
                d.from_hint = Some("여러 안티그래비티 세션에서 참조".into());
            }
            RefMatch::Missing => {}
        }
    }
    ambiguous
}

fn rank(s: LeadState) -> u8 {
    match s {
        LeadState::Working => 0,
        LeadState::NeedsInput => 1,
        LeadState::Stopped => 2,
        LeadState::Idle => 3,
    }
}

fn claude_empty_note(text: &str) -> &'static str {
    let l = text.to_lowercase();
    if l.contains("failed to authenticate") || l.contains("session expired") || l.contains("oauth") {
        "터미널용 Claude Code 로그인이 만료됐어요 · 터미널에서 claude 실행 후 /login"
    } else if l.contains("total cost") {
        // Run without a console, the CLI hides "OAuth session expired" and prints only this
        // empty cost table (checked 2026-10-25; API-key variables are already removed).
        "터미널용 Claude 로그인이 끊겨 한도를 못 읽어요 · 터미널에서 claude 실행 후 /login"
    } else if l.contains("log in") || l.contains("login") || l.contains("not logged") {
        "Claude 로그인이 필요해요"
    } else if l.contains("api key") || l.contains("api usage") {
        "API 키로 쓰는 중이라 한도 정보가 없어요"
    } else {
        "사용량 화면을 읽지 못했어요"
    }
}

impl Engine {
    pub fn new(paths: Paths, with_probes: bool) -> Self {
        let now = crate::time::now_ms();
        let mut book = UsageBook::new();
        if let JsonRead::Ok(v) = files::read_json(&paths.cache_path()) {
            book.load_cache(&v);
        }
        let probes = with_probes.then(|| {
            let dir = paths.probe_dir();
            let _ = std::fs::create_dir_all(&dir);
            Probes::new(&paths.home, now, Some(dir))
        });
        if let Some(p) = &probes {
            if !p.has_claude() {
                book.mark_unavailable(Vendor::Claude, "Claude Code 를 찾지 못했어요");
            }
            if !p.has_codex() {
                book.mark_unavailable(Vendor::Openai, "Codex 를 찾지 못했어요");
            }
            if !p.has_agy() {
                book.mark_unavailable(Vendor::Google, "안티그래비티(agy)를 찾지 못했어요");
            }
        }
        // Until an Antigravity run log names the account, one fixed key keeps Gemini in the cache so
        // a restart shows the last numbers as 「지난 값」 (a cache that already names one keeps it).
        if book.account_key(Vendor::Google).is_none() {
            book.set_account(Vendor::Google, &usage::AccountId { key: GOOGLE_KEY.into(), label: "Gemini · 안티그래비티·웹".into() }, now);
        }
        let web_id = WebIdentity::load(&paths.gemini_accounts_path());
        // Saved before the lane Chrome's account last changed: another account's web numbers.
        book.drop_windows(Vendor::Google, |w| w.label.starts_with('웹') && w.observed_at.unwrap_or(0) < web_id.since);
        book.dirty = false;
        let has_cached_agy = book.windows(Vendor::Google).iter().any(|w| !w.label.starts_with('웹') && !w.label.starts_with("막힘"));
        let agy_observed_at = if has_cached_agy {
            book.windows(Vendor::Google)
                .iter()
                .filter(|w| !w.label.starts_with('웹') && !w.label.starts_with("막힘"))
                .filter_map(|w| w.observed_at)
                .max()
                .unwrap_or_else(|| book.observed_at(Vendor::Google))
        } else {
            0
        };
        Engine {
            cw: ClaudeWorkerScanner::new(paths.harness_root.join("state").join("claude-worker")),
            cw_now: None,
            cw_readers: Vec::new(),
            fleet: FleetReader::new(&paths.home, &paths.harness_root),
            fleet_events: Vec::new(),
            claude: ClaudeReader::new(paths.home.clone()),
            codex: CodexReader::new(paths.home.clone()),
            antigravity: AntigravityReader::new(paths.home.clone()),
            harness: HarnessScanner::new(paths.harness_root.clone()),
            gemini: GeminiReader::new(paths.harness_root.clone()),
            slow: None,
            slow_at: 0,
            agy: None,
            agy_observed_at,
            agy_full_probe_at: 0,
            agy_fallback_stamp: None,
            agy_ledger: None,
            google_sent: None,
            agy_login: AgyLoginWatch::new(&paths.home),
            agy_login_seen: None,
            google_switch_at: 0,
            google_gen: 1,
            web_id,
            ais: AisReader::new(paths.harness_root.clone()),
            ais_now: None,
            channel_events: Vec::new(),
            refresh_wanted: None,
            pro_refresh_wanted: false,
            claude_gen: 1,
            codex_gen: 1,
            state_seq: 0,
            pro: ProCounter::new(&paths.home, &paths.harness_root),
            claude_note: ClaudeNoteReader::new(&paths.harness_root),
            claude_note_now: None,
            claude_note_shown: None,
            pro_now: None,
            codex_plan: None,
            codex_alive: None,
            agy_app: None,
            probe_dir_norm: norm_path(&paths.probe_dir().to_string_lossy()),
            paths,
            clock: SteadyClock::default(),
            last_wall: 0,
            book,
            probes,
            claude_cfg: None,
            claude_cfg_read_at: i64::MIN / 2,
            codex_auth: None,
            claude_login: None,
            last_sig: None,
            last_emit: 0,
            last_cache_write: 0,
            cache_failed: false,
            last_shared_write: i64::MIN / 2,
            titles: HashMap::new(),
        }
    }

    /// `Vendor::Google` is the `agy` probe.
    fn want_probe(&mut self, v: Vendor, now: i64) {
        if let Some(p) = self.probes.as_mut() {
            match v {
                Vendor::Claude => p.want_claude_now(now),
                Vendor::Openai => p.want_codex_now(now),
                Vendor::Google => p.want_agy_now(now),
            }
        }
    }

    /// The signed-in Claude account, from `~/.claude.json` (`oauthAccount`, no tokens there).
    fn watch_claude_account(&mut self, now: i64, steady: i64) {
        let path = self.paths.home.join(".claude.json");
        let st = files::stamp(&path);
        if st == self.claude_cfg || now - self.claude_cfg_read_at < CFG_MIN_GAP_MS {
            return;
        }
        self.claude_cfg_read_at = now;
        match files::read_json(&path) {
            JsonRead::Ok(cfg) => {
                self.claude_cfg = st;
                match usage::claude_account(&cfg) {
                    Some(id) => {
                        let switched = self.book.set_account(Vendor::Claude, &id, now);
                        if switched {
                            self.claude_gen = self.claude_gen.wrapping_add(1);
                        }
                        // Claude Code's own last fetch, for this account. While it is fresh the slow
                        // `/usage` probe waits; it runs only when nothing newer has come for a while.
                        let cached = usage::parse_claude_cache(&cfg);
                        if let Some((at, ws)) = cached.clone() {
                            self.book.offer(Vendor::Claude, Some(&id.key), ws, at);
                            if (0..CLAUDE_CACHE_FRESH_MS).contains(&(now - at)) {
                                if let Some(p) = self.probes.as_mut() {
                                    p.claude_not_before(steady + CLAUDE_CACHE_FRESH_MS - (now - at));
                                }
                            }
                        }
                        if switched && cached.is_none() {
                            self.want_probe(Vendor::Claude, steady);
                        }
                    }
                    None => {
                        if self.book.has_numbers(Vendor::Claude) {
                            self.claude_gen = self.claude_gen.wrapping_add(1);
                            self.book.invalidate(Vendor::Claude, now, "Claude 로그인 정보가 없어요");
                        }
                    }
                }
            }
            // Half-written: the stamp is not recorded, so it is read again shortly.
            JsonRead::Corrupt => {}
            JsonRead::Missing => {
                // VSM #13 + P1-11: missing .claude.json clears stale numbers and bumps auth gen.
                if self.claude_cfg.is_some() || self.book.has_numbers(Vendor::Claude) {
                    self.claude_gen = self.claude_gen.wrapping_add(1);
                    self.book.invalidate(Vendor::Claude, now, "Claude 로그인 정보가 없어요");
                }
                self.claude_cfg = None;
            }
        }
    }

    fn watch_claude_login(&mut self, now: i64, steady: i64) {
        let st = files::stamp(&self.paths.home.join(".claude").join(".credentials.json"));
        match self.claude_login {
            None => self.claude_login = Some(st),
            Some(prev) if prev != st => {
                self.claude_login = Some(st);
                if st.is_none() {
                    self.claude_gen = self.claude_gen.wrapping_add(1);
                    if self.book.has_numbers(Vendor::Claude) {
                        self.book.invalidate(Vendor::Claude, now, "터미널 Claude 로그인이 삭제돼 확인 중");
                    }
                    self.want_probe(Vendor::Claude, steady);
                } else if !self.book.has_numbers(Vendor::Claude) {
                    self.want_probe(Vendor::Claude, steady);
                }
            }
            _ => {}
        }
    }

    /// Codex login changes. Only the file's size and time are looked at, never its contents.
    fn watch_codex_auth(&mut self, now: i64, steady: i64) {
        let st = files::stamp(&self.paths.home.join(".codex").join("auth.json"));
        match self.codex_auth {
            None => self.codex_auth = Some(st),
            Some(prev) if prev != st => {
                self.codex_auth = Some(st);
                self.codex_gen = self.codex_gen.wrapping_add(1);
                self.codex_plan = None;
                self.book.invalidate(Vendor::Openai, now, "Codex 로그인이 바뀌어 확인 중");
                self.want_probe(Vendor::Openai, steady);
            }
            _ => {}
        }
    }

    /// One line per odd probe answer in `%LOCALAPPDATA%\relay\probe.log`, started over past 256KB.
    fn log_probe(&self, line: &str) {
        use std::io::Write;
        let path = self.paths.data_dir.join("probe.log");
        if files::stamp(&path).map(|s| s.len > 256 * 1024).unwrap_or(false) {
            let _ = std::fs::remove_file(&path);
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(f, "{} {}", crate::time::now_ms(), line);
        }
    }

    fn probe_failed(&mut self, v: Vendor, err: &str) {
        self.log_probe(&format!("{v:?} failed: {err}"));
        if self.book.has_numbers(v) {
            self.book.set_note(v, Some(format!("새 값 확인 실패({}) · 지난 값", short(err, 20))));
        } else {
            self.book.mark_unavailable(v, &format!("사용량 확인 실패 · {}", short(err, 24)));
        }
    }

    fn apply_probe(&mut self, r: ProbeResult, now: i64) {
        match r {
            ProbeResult::Claude { gen, .. } if gen != self.claude_gen => {
                self.log_probe("claude answer dropped: started before Claude account/login changed");
            }
            ProbeResult::Claude { account_key, finished_ms, output, .. } => match output {
                Ok(text) => {
                    let ws = usage::parse_claude_panel(&text);
                    if ws.is_empty() {
                        self.book.mark_unavailable(Vendor::Claude, claude_empty_note(&text));
                        self.log_probe(&format!("claude unparsed: {}", short(&text.replace(['\r', '\n'], " "), 200)));
                    } else {
                        self.book.offer(Vendor::Claude, account_key.as_deref(), ws, finished_ms);
                        if let Some(p) = self.probes.as_mut() {
                            p.note_success(Vendor::Claude);
                        }
                    }
                }
                Err(e) => self.probe_failed(Vendor::Claude, &e),
            },
            ProbeResult::Codex { gen, .. } if gen != self.codex_gen => {
                self.log_probe("codex answer dropped: started before Codex login changed");
            }
            ProbeResult::Codex { finished_ms, output, .. } => match output {
                Ok(v) => {
                    if let Some(plan) = usage::app_server_plan(&v) {
                        self.codex_plan = Some(plan);
                    }
                    let (acct, ws) = usage::parse_app_server(&v);
                    // The answer names its own account: file it there before offering numbers.
                    if let Some(a) = &acct {
                        self.book.set_account(Vendor::Openai, a, now);
                    }
                    if ws.is_empty() {
                        self.book.mark_unavailable(Vendor::Openai, "Codex 한도 정보가 없어요");
                    } else {
                        self.book.offer(Vendor::Openai, acct.as_ref().map(|a| a.key.as_str()), ws, finished_ms);
                        if let Some(p) = self.probes.as_mut() {
                            p.note_success(Vendor::Openai);
                        }
                    }
                }
                Err(e) => self.probe_failed(Vendor::Openai, &e),
            },
            // Started before an account switch or on a stale account generation: drop it (COS P1 #6).
            ProbeResult::Agy { gen, started_ms, .. } if gen != self.google_gen || started_ms < self.google_switch_at => {
                self.log_probe("agy answer dropped: started before the Antigravity account changed");
            }
            ProbeResult::Agy { finished_ms, output, .. } => match output {
                Ok(text) if text.trim().is_empty() => {
                    // Like the worker's F-AUTH-LOST: a silent run means the CLI login dropped.
                    self.log_probe("agy answered nothing");
                    self.agy_failed("안티그래비티 로그인이 끊긴 것 같아요 · 터미널에서 agy 한 번 실행");
                }
                Ok(text) => match serde_json::from_str::<serde_json::Value>(text.trim()).map_err(|e| e.to_string()).and_then(|v| usage::parse_agy_usage(&v, finished_ms)) {
                    Ok(ws) => {
                        self.agy_full_probe_at = self.agy_full_probe_at.max(finished_ms);
                        // COS P2 #14: if a newer `usage-fallback.json` already updated 5h/weekly,
                        // keep those fresher primary windows and merge only secondary windows from
                        // this slightly older full probe.
                        match &mut self.agy {
                            Some((prev_at, prev_ws)) if *prev_at > finished_ms => {
                                let mut merged = Vec::new();
                                for pw in prev_ws.iter() {
                                    if pw.label == "5시간" || pw.label == "주간" {
                                        merged.push(pw.clone());
                                    } else if let Some(fw) = ws.iter().find(|w| w.label == pw.label) {
                                        if pw.observed_at.unwrap_or(0) >= finished_ms {
                                            merged.push(pw.clone());
                                        } else {
                                            let mut w = fw.clone();
                                            w.observed_at = Some(finished_ms);
                                            merged.push(w);
                                        }
                                    } else {
                                        merged.push(pw.clone());
                                    }
                                }
                                for fw in ws {
                                    if !merged.iter().any(|m| m.label == fw.label) {
                                        let mut w = fw;
                                        w.observed_at = Some(finished_ms);
                                        merged.push(w);
                                    }
                                }
                                merged.sort_by_key(|w| (w.label.contains(" · "), !w.label.starts_with("5시간")));
                                *prev_ws = merged;
                            }
                            _ => {
                                self.agy = Some((finished_ms, ws));
                                self.agy_observed_at = self.agy_observed_at.max(finished_ms);
                            }
                        }
                        if let Some(p) = self.probes.as_mut() {
                            p.note_success(Vendor::Google);
                        }
                    }
                    Err(e) => {
                        self.log_probe(&format!("agy unparsed ({e}): {}", short(&text.replace(['\r', '\n'], " "), 200)));
                        self.agy_failed(&format!("안티그래비티 한도를 읽지 못했어요 · {}", short(&e, 24)));
                    }
                },
                Err(e) => {
                    self.log_probe(&format!("Google failed: {e}"));
                    self.agy_failed(&format!("안티그래비티 확인 실패 · {}", short(&e, 24)));
                }
            },
        }
    }

    /// Keeps the last numbers, if any, with the reason next to them.
    fn agy_failed(&mut self, note: &str) {
        if self.agy.is_some() {
            self.book.set_note(Vendor::Google, Some(format!("{note} · 지난 값")));
        } else {
            self.book.mark_unavailable(Vendor::Google, note);
        }
    }

    /// Antigravity's own numbers, a worker's quota stop newer than them, then web Gemini. Handed to
    /// the book only when something changed. Read time: the probe's, else the newest other record.
    fn offer_google(&mut self, stops: &[(i64, UsageWindow)], web: &[UsageWindow], now: i64) {
        let agy_at = self.agy.as_ref().map(|a| a.0);
        let mut ws: Vec<UsageWindow> = self.agy.as_ref().map(|a| a.1.clone()).unwrap_or_default();
        // A worker's quota stop counts only when newer than the last usage read and than the last
        // account change: the old account's 「막힘」 must not stay on the new one.
        let floor = agy_at.unwrap_or(0).max(self.google_switch_at);
        let stops: Vec<&(i64, UsageWindow)> = stops.iter().filter(|(at, _)| *at > floor).collect();
        ws.extend(stops.iter().map(|(_, w)| w.clone()));
        // Web numbers read under the lane Chrome's previous Google account or while signed out are left out (P1-11).
        let web: Vec<&UsageWindow> = if self.web_id.signed_out {
            Vec::new()
        } else {
            web.iter().filter(|w| w.observed_at.unwrap_or(0) >= self.web_id.since).collect()
        };
        ws.extend(web.iter().map(|w| (*w).clone()));
        if ws.is_empty() {
            // VSM #14: if derived quota-stop windows cleared with no remaining windows, drop them.
            if self.google_sent.take().is_some() {
                self.book.drop_windows(Vendor::Google, |_| true);
            }
            return;
        }
        let at = agy_at.or_else(|| stops.iter().map(|s| s.0).chain(web.iter().filter_map(|w| w.observed_at)).max()).unwrap_or(now);
        if self.google_sent.as_ref() == Some(&(at, ws.clone())) {
            return;
        }
        let key = self.book.account_key(Vendor::Google);
        // If only derived/web windows changed (e.g. a temporary quota stop cleared) or a cached web
        // observation was newer than Antigravity's observation (COS P2 #12), drop stale windows first
        // so the authoritative combined Google window list is accepted.
        if self.google_sent.as_ref().is_some_and(|(prev_at, _)| at < *prev_at) || at < self.book.observed_at(Vendor::Google) {
            self.book.drop_windows(Vendor::Google, |_| true);
        }
        if self.book.offer(Vendor::Google, key.as_deref(), ws.clone(), at) {
            self.google_sent = Some((at, ws));
        }
    }

    /// Reads `state/agy-limit-watch/usage-fallback.json` written when `agy-limit-watch` directly
    /// queried `agy -p /usage`. When newer than Relay's own last Antigravity observation and
    /// matching the active Google account key, merges the 5h/weekly windows so Relay reflects fresh
    /// Antigravity usage within seconds without waiting 20 minutes or spawning a duplicate `agy.exe`.
    fn read_agy_fallback(&mut self, now: i64, steady: i64) {
        let path = self.paths.harness_root.join("state").join("agy-limit-watch").join("usage-fallback.json");
        let st = files::stamp(&path);
        if self.agy_fallback_stamp == Some(st) {
            return;
        }
        let JsonRead::Ok(v) = files::read_json(&path) else {
            if st.is_none() {
                self.agy_fallback_stamp = Some(None);
            }
            return;
        };
        self.agy_fallback_stamp = Some(st);
        if v["source"].as_str() != Some("agy-cli") {
            return;
        }
        let Some(observed_at) = v["observedAt"].as_i64().filter(|&t| t > 0 && t <= now + 60_000) else {
            return;
        };
        if observed_at < self.google_switch_at {
            return;
        }
        if matches!(self.agy_login_seen, Some(AgyLogin::SignedOut)) {
            return;
        }
        // COS P2 #12: compare only against Antigravity's own observation time, never web Gemini's.
        if observed_at <= self.agy_observed_at {
            return;
        }
        // COS P1 #5: require an explicit non-empty `accountKey` (`agy-<hash>` → `agy:<hash>`).
        let Some(fk) = v["accountKey"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(|k| k.replacen("agy-", "agy:", 1)) else {
            return;
        };
        let cur = self.book.account_key(Vendor::Google);
        let same_known_account = match cur.as_deref() {
            None | Some(GOOGLE_KEY) => {
                // Bind placeholder key to the fallback's concrete account and drop unowned non-web
                // windows so a subsequent login on a different account triggers a clean wipe.
                self.book.drop_windows(Vendor::Google, |w| !w.label.starts_with('웹'));
                self.book.rekey(Vendor::Google, &usage::AccountId { key: fk.clone(), label: "Gemini · 안티그래비티·웹".into() });
                self.agy = None;
                self.agy_full_probe_at = 0;
                false
            }
            Some(c) if c == fk => true,
            Some(_) => return,
        };
        let mut fresh: Vec<UsageWindow> = Vec::new();
        if let Some(fh) = v.get("fiveHour").filter(|o| o["hasBucket"].as_bool() == Some(true)) {
            if let Some(used) = fh["used"].as_f64() {
                let used = used.clamp(0.0, 100.0) as f32;
                let resets_at = fh["resetsAtMs"].as_i64().filter(|&t| t > 0);
                let reached = fh["reached"].as_bool().unwrap_or(false) || used >= 99.95;
                fresh.push(UsageWindow { label: "5시간".into(), used_percent: used, resets_at, reset_text: None, reached, observed_at: None });
            }
        }
        if v["hasWeekly"].as_bool() == Some(true) {
            if let Some(used) = v["used"].as_f64() {
                let used = used.clamp(0.0, 100.0) as f32;
                let resets_at = v["resetsAtMs"].as_i64().filter(|&t| t > 0);
                let reached = v["reached"].as_bool().unwrap_or(false) || used >= 99.95;
                fresh.push(UsageWindow { label: "주간".into(), used_percent: used, resets_at, reset_text: None, reached, observed_at: None });
            }
        }
        if fresh.is_empty() {
            return;
        }
        // Preserve secondary model-group windows (e.g. `주간 · Claude·GPT`) only from the same known
        // account, stamping their own observation time so stale secondary buckets stay transparent.
        if same_known_account {
            let prev_at = self.agy_full_probe_at.max(self.agy.as_ref().map(|a| a.0).unwrap_or(0));
            let base_windows: Vec<UsageWindow> = self
                .agy
                .as_ref()
                .map(|a| a.1.clone())
                .unwrap_or_else(|| self.book.windows(Vendor::Google).iter().filter(|w| !w.label.starts_with('웹') && !w.label.starts_with("막힘")).cloned().collect());
            for mut w in base_windows {
                if !fresh.iter().any(|n| n.label == w.label) {
                    if w.observed_at.is_none() && prev_at > 0 && prev_at < observed_at {
                        w.observed_at = Some(prev_at);
                    }
                    fresh.push(w);
                }
            }
        }
        fresh.sort_by_key(|w| (w.label.contains(" · "), !w.label.starts_with("5시간")));
        self.agy = Some((observed_at, fresh));
        self.agy_observed_at = observed_at;
        // COS P2 #13: cap full-probe deferral so secondary windows refresh at least every 60 minutes.
        const MAX_FULL_PROBE_DEFER_MS: i64 = 3 * crate::probes::AGY_EVERY_MS;
        let full_probe_recent = self.agy_full_probe_at > 0 && now - self.agy_full_probe_at < MAX_FULL_PROBE_DEFER_MS;
        if full_probe_recent && (0..AGY_FALLBACK_FRESH_MS).contains(&(now - observed_at)) {
            if let Some(p) = self.probes.as_mut() {
                p.agy_not_before(steady + AGY_FALLBACK_FRESH_MS - (now - observed_at));
            }
        }
    }

    /// The Antigravity login from the CLI's run logs. A different account clears the old numbers
    /// at once and reads the new ones right away; a sign-out clears them too (2026-11-26: Relay
    /// kept the old account's 「소진」 for an hour after the user switched).
    fn watch_agy_login(&mut self, login: Option<AgyLogin>, now: i64, steady: i64) {
        let Some(login) = login else { return };
        if self.agy_login_seen.as_ref() == Some(&login) {
            return;
        }
        let was_out = matches!(self.agy_login_seen, Some(AgyLogin::SignedOut));
        self.agy_login_seen = Some(login.clone());
        match login {
            AgyLogin::SignedIn { key, label } => {
                let id = usage::AccountId { key: key.clone(), label };
                let cur = self.book.account_key(Vendor::Google);
                if cur.is_none() || cur.as_deref() == Some(GOOGLE_KEY) {
                    // Numbers saved before Relay could tell whose they were: named now, replaced by
                    // the next read.
                    self.book.rekey(Vendor::Google, &id);
                } else if self.book.set_account(Vendor::Google, &id, now) {
                    self.agy_account_changed(now, steady);
                } else {
                    self.book.set_label(Vendor::Google, &id.label);
                    if was_out {
                        // The same account signed back in: its numbers were cleared at sign-out.
                        self.agy_account_changed(now, steady);
                    }
                }
            }
            AgyLogin::SignedOut => {
                self.book.invalidate(Vendor::Google, now, "안티그래비티 로그아웃 상태 · 다시 로그인하면 새 값을 읽어요");
                self.agy = None;
                self.agy_observed_at = 0;
                self.agy_full_probe_at = 0;
                self.google_sent = None;
                self.google_switch_at = now;
                self.google_gen = self.google_gen.wrapping_add(1);
            }
        }
    }

    /// Fresh numbers from every source on the next tick (the settings panel's 「사용량 지금 다시 확인」).
    pub fn refresh_usage(&mut self) {
        self.refresh_wanted = Some(None);
    }

    /// Fresh numbers from one specific vendor on the next tick.
    pub fn refresh_vendor(&mut self, vendor: Vendor) {
        self.refresh_wanted = Some(Some(vendor));
    }

    /// Forces immediate `pro-window.json` reload and recount on the next tick (P2-07).
    pub fn refresh_pro(&mut self) {
        self.pro_refresh_wanted = true;
    }

    /// Ensures emitted `RelayState::seq` continues strictly above `prev_seq` across engine rebuilds (P1-08).
    pub fn set_min_seq(&mut self, prev_seq: u64) {
        if self.state_seq < prev_seq {
            self.state_seq = prev_seq;
        }
    }

    fn agy_account_changed(&mut self, now: i64, steady: i64) {
        self.agy = None;
        self.agy_observed_at = 0;
        self.agy_full_probe_at = 0;
        self.agy_fallback_stamp = None;
        self.google_sent = None;
        self.google_switch_at = now;
        self.google_gen = self.google_gen.wrapping_add(1);
        if let Some(p) = self.probes.as_mut() {
            p.agy_account_changed(steady);
        }
    }

    /// The lane Chrome's Google account. A change or explicit sign-out hides prior web numbers
    /// until the next web use reads the new account's page (VSM #15).
    fn watch_web_account(&mut self, acct: Option<WebAccount>, now: i64) {
        let Some(state) = acct else { return };
        match state {
            WebAccount::SignedOut => {
                if self.web_id.signed_out && self.web_id.key.is_none() {
                    return;
                }
                let had = self.web_id.key.is_some();
                self.web_id.key = None;
                self.web_id.label = None;
                self.web_id.signed_out = true;
                // P1-11: always advance `since` on sign-out so historical web numbers never reappear.
                self.web_id.since = self.web_id.since.max(now);
                if had {
                    self.web_id.switched_at = Some(now);
                }
                self.book.drop_windows(Vendor::Google, |w| w.label.starts_with('웹'));
                self.google_sent = None;
                self.web_id.save(&self.paths.gemini_accounts_path());
            }
            WebAccount::SignedIn(key, label) => {
                if !self.web_id.signed_out && self.web_id.key.as_deref() == Some(key.as_str()) {
                    if self.web_id.label.as_deref() != Some(label.as_str()) {
                        self.web_id.label = Some(label);
                        self.web_id.save(&self.paths.gemini_accounts_path());
                    }
                    return;
                }
                let changed = self.web_id.key.is_some() || self.web_id.signed_out;
                self.web_id.key = Some(key);
                self.web_id.label = Some(label);
                self.web_id.signed_out = false;
                if changed {
                    self.web_id.since = now;
                    self.web_id.switched_at = Some(now);
                    self.book.drop_windows(Vendor::Google, |w| w.label.starts_with('웹'));
                    self.google_sent = None;
                }
                self.web_id.save(&self.paths.gemini_accounts_path());
            }
        }
    }

    fn gemini_accounts(&self) -> GeminiAccounts {
        let agy = match &self.agy_login_seen {
            Some(AgyLogin::SignedIn { label, .. }) => Some(label.clone()),
            _ => None,
        };
        GeminiAccounts {
            agy,
            agy_signed_out: matches!(self.agy_login_seen, Some(AgyLogin::SignedOut)),
            agy_switched_at: (self.google_switch_at > 0).then_some(self.google_switch_at),
            web: self.web_id.label.clone(),
            web_signed_out: self.web_id.signed_out,
            web_switched_at: self.web_id.switched_at,
        }
    }

    /// The session-written note (`claude_note.rs`) becomes the Claude column only when it was read
    /// later than everything already there: Claude Code's `cachedUsageUtilization.fetchedAtMs`, a
    /// `/usage` probe answer, the numbers saved before a restart. Offered once per reading.
    /// The note names no account, so it goes in as an account-less reading: one read before the
    /// last login change is refused, and a switch clears it with the rest (`UsageBook::offer`).
    /// Over `NOTE_STALE_MS` old it says so with the usual 「지난 값」 note.
    fn offer_claude_note(&mut self, now: i64) {
        if let Some((at, ws)) = &self.claude_note_now {
            let newer = *at > self.book.observed_at(Vendor::Claude);
            if newer && self.book.account_key(Vendor::Claude).is_some() && self.book.offer(Vendor::Claude, None, ws.clone(), *at) {
                self.claude_note_shown = Some(*at);
            }
        }
        // Something newer replaced it, or a switch cleared it.
        let showing = self.claude_note_shown.filter(|at| *at == self.book.observed_at(Vendor::Claude) && self.book.has_numbers(Vendor::Claude));
        self.claude_note_shown = showing;
        if let Some(at) = showing.filter(|at| now - at > NOTE_STALE_MS) {
            let note = format!("앱에서 읽은 값 · {}시간 전 · 지난 값", (now - at) / 3_600_000);
            if self.book.note(Vendor::Claude) != Some(note.as_str()) {
                self.book.set_note(Vendor::Claude, Some(note));
            }
        }
    }

    fn meter(dest: &Destination, accounts: &[AccountUsage], dispatches: &[Dispatch], pro: Option<&ProCount>) -> DestMeter {
        let starved = dispatches.iter().any(|d| d.dest.key == dest.key && d.state == DispatchState::QuotaStopped);
        // Web Pro has its own weekly count; the Codex percentages say nothing about it.
        if let (Lane::CosWebGpt, true, Some(p)) = (&dest.lane, dest.key.contains("pro"), pro) {
            return match p.cap {
                Some(cap) => {
                    let frac = (p.used as f32 / cap as f32).min(1.0);
                    let level = if starved || p.used >= cap { Level::Bad } else { Level::from_used_percent(frac * 100.0) };
                    DestMeter { dest_key: dest.key.clone(), fraction: Some(frac), label: format!("웹 Pro {}/{}", p.used, cap), level }
                }
                // The plan's cap is not known: the count alone, never a made-up fraction.
                None => DestMeter { dest_key: dest.key.clone(), fraction: None, label: format!("웹 Pro {}회", p.used), level: if starved { Level::Bad } else { Level::Ok } },
            };
        }
        // Gemini's windows belong to one route each: Antigravity's limit says nothing about web Gemini,
        // and its Claude·GPT group says nothing about a Gemini model (COS P2 #17).
        let third_party = dest.key.contains("claude") || dest.key.contains("gpt");
        let unknown_group = dest.key.ends_with(":unknown");
        let fits = |w: &UsageWindow| match dest.lane {
            Lane::Antigravity => !w.label.starts_with('웹') && (third_party || !w.label.contains("Claude·GPT")),
            Lane::Subagent if dest.vendor == Some(Vendor::Google) => {
                if unknown_group {
                    false
                } else if third_party {
                    !w.label.starts_with('웹') && w.label.contains("Claude·GPT")
                } else {
                    !w.label.starts_with('웹') && !w.label.contains("Claude·GPT")
                }
            }
            Lane::WebGemini => w.label.starts_with('웹'),
            _ => true,
        };
        let worst = dest
            .vendor
            .and_then(|v| accounts.iter().find(|a| a.vendor == v))
            .and_then(|a| {
                a.windows
                    .iter()
                    .filter(|w| !w.reset_text.as_deref().unwrap_or("").starts_with("초기화 지남") && fits(w))
                    .max_by(|x, y| x.used_percent.total_cmp(&y.used_percent))
            });
        match worst {
            Some(w) if w.reached => DestMeter { dest_key: dest.key.clone(), fraction: Some(1.0), label: "한도 소진".into(), level: Level::Bad },
            Some(w) => {
                let level = if starved { Level::Bad } else { Level::from_used_percent(w.used_percent) };
                DestMeter { dest_key: dest.key.clone(), fraction: Some(w.used_percent / 100.0), label: format!("{} {:.0}%", w.label, w.used_percent), level }
            }
            None if starved => DestMeter { dest_key: dest.key.clone(), fraction: None, label: "한도·잔액 부족".into(), level: Level::Bad },
            None => DestMeter {
                dest_key: dest.key.clone(),
                fraction: None,
                label: match (dest.vendor, &dest.lane) {
                    (Some(Vendor::Google), Lane::WebGemini) => "쓴 뒤에 표시".into(),
                    (Some(_), _) => "확인 중".into(),
                    (None, _) => "잔액 정보 없음".into(),
                },
                level: Level::Ok,
            },
        }
    }

    /// A claude-worker destination shows its own account's use, never the main Claude login's.
    fn worker_meter(dest: &Destination, workers: &[AccountUsage], dispatches: &[Dispatch]) -> DestMeter {
        let starved = dispatches.iter().any(|d| d.dest.key == dest.key && d.state == DispatchState::QuotaStopped);
        let empty = |label: &str| DestMeter { dest_key: dest.key.clone(), fraction: None, label: label.into(), level: if starved { Level::Bad } else { Level::Ok } };
        match workers.iter().find(|a| Some(&a.account_key) == dest.provider.as_ref()).filter(|a| !a.windows.is_empty()) {
            // Every window reset since a worker last ran: nothing is being checked, the next run tells.
            Some(a) if a.windows.iter().all(|w| w.reset_text.as_deref().is_some_and(|t| t.starts_with("초기화 지남"))) => empty("초기화 지남 · 쓸 때 갱신"),
            Some(a) => Self::meter(dest, std::slice::from_ref(a), dispatches, None),
            None if starved => empty("한도 소진"),
            None => empty("한도 기록 없음"),
        }
    }

    /// `usage-cache.json`'s content plus Antigravity's blocked state, in `shared_usage_path`.
    /// A failure here is not shown: the window does not depend on this copy.
    /// `antigravity.blocked` (read by the quota-pointer hook) is any used-up Gemini or Argon window
    /// whose reset is still ahead, from the usage probe or a worker's quota stop.
    fn write_shared(&mut self, now: i64, wall: i64) {
        self.last_shared_write = now;
        let windows = self.book.windows(Vendor::Google);
        let agy: Vec<&UsageWindow> = windows.iter().filter(|w| !w.label.starts_with('웹') && !w.label.contains("Claude·GPT")).collect();
        let blocked: Vec<&&UsageWindow> = agy.iter().filter(|w| w.reached && w.resets_at.is_none_or(|r| r > now)).collect();
        let row = |w: &UsageWindow| serde_json::json!({"label": w.label, "used": w.used_percent, "resets_at": w.resets_at, "reached": w.reached});
        let web: Vec<serde_json::Value> = windows.iter().filter(|w| w.label.starts_with('웹')).map(row).collect();
        let web_at = windows.iter().filter(|w| w.label.starts_with('웹')).filter_map(|w| w.observed_at).max();
        let mut v = self.book.to_cache();
        v["written_at"] = wall.into();
        v["antigravity"] = serde_json::json!({
            "blocked": !blocked.is_empty(),
            // Every blocked model is free again by then.
            "resets_at": blocked.iter().filter_map(|w| w.resets_at).max(),
            "models": blocked.iter().map(|w| serde_json::json!({"label": w.label, "resets_at": w.resets_at})).collect::<Vec<_>>(),
            "observed_at": self.agy.as_ref().map(|a| a.0).unwrap_or(self.slow_at),
            "windows": agy.iter().map(|w| row(w)).collect::<Vec<_>>(),
        });
        v["web_gemini"] = serde_json::json!({"windows": web, "observed_at": web_at});
        // Which Google accounts these belong to, and AI Studio's 24-hour count (2026-11-26).
        v["gemini_accounts"] = serde_json::to_value(self.gemini_accounts()).unwrap_or_default();
        v["ai_studio"] = serde_json::to_value(&self.ais_now).unwrap_or_default();
        // claude-worker accounts, apart from the main login's `vendors.claude` (2026-11-11). A window
        // past its reset reads 0 with its `reset_text`; `observed_at` is the newest worker record.
        let workers: serde_json::Map<String, serde_json::Value> = self
            .cw_now
            .as_ref()
            .map(|cw| {
                cw.usage
                    .iter()
                    .map(|a| {
                        let rows: Vec<serde_json::Value> = a.windows.iter().map(|w| serde_json::json!({"label": w.label, "used": w.used_percent, "resets_at": w.resets_at, "reached": w.reached, "reset_text": w.reset_text})).collect();
                        (a.account_key.clone(), serde_json::json!({"windows": rows, "observed_at": a.observed_at, "source": a.source, "note": a.note}))
                    })
                    .collect()
            })
            .unwrap_or_default();
        v["claude_worker"] = serde_json::Value::Object(workers);
        let _ = files::write_atomic(&self.paths.shared_usage_path(), &serde_json::to_vec(&v).unwrap_or_default());
    }

    /// One round. Returns a state only when something changed or a heartbeat is due.
    ///
    /// Two clocks: records carry wall-clock stamps, so every age ("no heartbeat for 2 minutes")
    /// is measured against `now`, the wall clock. Timers and probe scheduling run on `steady`,
    /// which never goes back. Measuring ages on a clock that differs from the records' clock is
    /// what made a set-back clock show live work as gone, or freeze the worker scan for an hour.
    pub fn tick(&mut self, wall: i64, probe: &dyn ProcessProbe) -> Option<RelayState> {
        // Lazy per-tick snapshot: fast single-PID checks cost ~12 µs without capturing the entire
        // OS process table; if any bulk query runs, ONE NtQuerySystemInformation snapshot serves all.
        let lazy_probe = TickProbe::new(probe);
        let probe: &dyn ProcessProbe = &lazy_probe;
        let steady = self.clock.observe(wall);
        let now = wall;
        let clock_back = self.last_wall != 0 && wall < self.last_wall - 5_000;
        let resumed = self.last_wall != 0 && (wall - self.last_wall > RESUME_GAP_MS || clock_back);
        self.last_wall = wall;
        if clock_back {
            self.book.on_clock_back(now);
            if let Some((at, _)) = &mut self.agy {
                if *at > now {
                    *at = now;
                }
            }
            if self.google_switch_at > now {
                self.google_switch_at = now;
            }
            if self.agy_observed_at > now {
                self.agy_observed_at = now;
            }
            if self.agy_full_probe_at > now {
                self.agy_full_probe_at = now;
            }
            if self.web_id.since > now {
                self.web_id.since = now;
            }
        }
        if resumed {
            self.want_probe(Vendor::Claude, steady);
            self.want_probe(Vendor::Openai, steady);
            self.want_probe(Vendor::Google, steady);
            self.claude_cfg_read_at = i64::MIN / 2;
            self.agy_fallback_stamp = None;
            self.last_cache_write = 0;
            self.slow = None;
        }

        if let Some(target) = self.refresh_wanted.take() {
            match target {
                None => {
                    if let Some(p) = self.probes.as_mut() {
                        p.force_vendor_now(Vendor::Claude, steady);
                        p.force_vendor_now(Vendor::Openai, steady);
                        p.force_vendor_now(Vendor::Google, steady);
                    }
                    self.claude_cfg_read_at = i64::MIN / 2;
                    self.claude_cfg = None;
                    self.agy_fallback_stamp = None;
                    self.slow = None;
                }
                Some(v) => {
                    if let Some(p) = self.probes.as_mut() {
                        p.force_vendor_now(v, steady);
                    }
                    match v {
                        Vendor::Claude => {
                            self.claude_cfg_read_at = i64::MIN / 2;
                            self.claude_cfg = None;
                            self.slow = None;
                        }
                        Vendor::Google => {
                            self.agy_fallback_stamp = None;
                            self.slow = None;
                        }
                        Vendor::Openai => {}
                    }
                }
            }
        }
        self.watch_claude_account(now, steady);
        self.watch_claude_login(now, steady);
        self.watch_codex_auth(now, steady);

        if self.pro_refresh_wanted {
            self.pro_refresh_wanted = false;
            self.pro.invalidate();
            self.pro_now = self.pro.scan(now, self.codex_plan.as_deref());
        }
        let claude = self.claude.scan(now, probe);
        let slow_due = self.slow.is_none() || now - self.slow_at >= SLOW_EVERY_MS || now < self.slow_at;
        if slow_due && (self.codex.has_open_task() || self.codex_alive.is_none()) {
            self.codex_alive = probe.codex_running();
        }
        let agy_active = self.antigravity.refresh_and_has_active(now);
        if (slow_due && (agy_active || self.agy_app.is_none())) || (agy_active && !matches!(self.agy_app, Some(AppLiveness::Running { .. }))) {
            self.agy_app = probe.antigravity_app();
        }
        let codex = self.codex.scan(now, self.codex_alive);
        let agy_scan = self.antigravity.scan(now, self.agy_app);
        if slow_due {
            self.slow_at = now;
            let harness_scan = self.harness.scan_ext(now, probe, &claude.owners);
            let gem = self.gemini.scan(now, probe);
            let ledger = files::stamp(&self.paths.harness_root.join("bridge").join("agy-token-ledger.jsonl"));
            let ledger_moved = self.agy_ledger.is_some_and(|prev| prev != ledger);
            self.agy_ledger = Some(ledger);
            if gem.receipts_changed || ledger_moved {
                self.want_probe(Vendor::Google, steady);
            }
            let login = self.agy_login.poll(now);
            self.watch_agy_login(login, now, steady);
            self.read_agy_fallback(now, steady);
            self.watch_web_account(gem.web_account_state.clone(), now);
            let (usage, ais_events) = self.ais.scan_activity(now, self.web_id.since);
            self.ais_now = Some(usage);
            let mut events = channel_history(&harness_scan.dispatches, ais_events, now);
            for event in &mut events {
                let input = event.input_path.take();
                let path = event.match_path.take().or_else(|| harness_scan.out_paths.get(&event.id).cloned());
                if event.source_id.is_none() {
                    let mut owners = agy_scan.worker_refs.iter().filter(|r| {
                        r.at_ms <= event.started_at.saturating_add(5_000)
                            && r.at_ms.abs_diff(event.started_at) <= AGY_LAUNCH_SLACK_MS as u64
                            && match &r.key {
                                AgyRefKey::OutPath(p) => path.as_ref() == Some(p) || input.as_ref() == Some(p),
                                AgyRefKey::RunId(id) => event.id.split('/').next_back() == Some(id.as_str()),
                                _ => false,
                            }
                    }).map(|r| &r.session_id);
                    if let Some(first) = owners.next() {
                        if owners.all(|owner| owner == first) {
                            event.source_id = Some(first.clone());
                        }
                    }
                }
                event.source_title = event.source_id.as_deref().and_then(|id| {
                    self.codex.title_of(id).or_else(|| agy_scan.leads.iter().find(|l| l.id == id).map(|l| l.title.clone()))
                        .or_else(|| self.antigravity.title_of(id))
                });
            }
            if events != self.channel_events {
                self.channel_events = events;
                self.last_sig = None;
            }
            self.slow = Some(Arc::new((harness_scan.dispatches, harness_scan.out_paths, gem.dispatches, gem.agy_stops, gem.web)));
            self.pro_now = self.pro.scan(now, self.codex_plan.as_deref());
            self.claude_note_now = self.claude_note.read();
            let cw = self.cw.scan(now, probe);
            self.cw_readers.retain(|(n, dir, _)| cw.accounts.iter().any(|a| a.name == *n && a.config_dir == *dir));
            for a in &cw.accounts {
                if !self.cw_readers.iter().any(|(n, _, _)| *n == a.name) {
                    self.cw_readers.push((a.name.clone(), a.config_dir.clone(), ClaudeReader::for_config_dir(&a.config_dir, &a.name)));
                }
            }
            self.cw_now = Some(cw);
        }
        // Every tick: a swarm of short tasks can start and end between two slow reads.
        self.fleet.scan(now, probe, &claude.owners);
        let slow_arc = self.slow.clone();
        let mut worker_leads = Vec::new();
        let mut worker_subs = Vec::new();
        for (_, _, r) in &mut self.cw_readers {
            let s = r.scan(now, probe);
            worker_leads.extend(s.leads);
            worker_subs.extend(s.dispatches);
        }
        let (cw_dispatches, worker_accounts) = match &self.cw_now {
            Some(cw) => {
                for l in &mut worker_leads {
                    if let Some((_, Some(name))) = cw.sessions.get(&l.id) {
                        l.title = name.clone();
                    }
                }
                (cw.dispatches.clone(), cw.usage.clone())
            }
            None => (Vec::new(), Vec::new()),
        };

        if let Some(rate) = codex.rate {
            self.book.offer(Vendor::Openai, None, rate.windows, rate.at_ms);
        }
        if let Some(p) = self.probes.as_mut() {
            if p.agy_due(steady) && probe.others_running("agy.exe") == Some(true) {
                p.agy_yield(steady, AGY_YIELD_MS);
            }
        }
        let results = match self.probes.as_mut() {
            Some(p) => p.poll(steady, self.book.account_key(Vendor::Claude), self.claude_gen, self.codex_gen, self.google_gen),
            None => Vec::new(),
        };
        for r in results {
            self.apply_probe(r, now);
        }
        if let Some(s) = &slow_arc {
            self.offer_google(&s.3, &s.4, now);
        } else {
            self.offer_google(&[], &[], now);
        }
        self.offer_claude_note(now);

        let mut problems = claude.problems;
        let wrote_cache = self.book.dirty && (now - self.last_cache_write >= CACHE_MIN_GAP_MS || now < self.last_cache_write);
        if wrote_cache {
            self.last_cache_write = now;
            let bytes = serde_json::to_vec(&self.book.to_cache()).unwrap_or_default();
            match files::write_atomic(&self.paths.cache_path(), &bytes) {
                Ok(()) => {
                    self.book.dirty = false;
                    self.cache_failed = false;
                }
                Err(_) => self.cache_failed = true,
            }
        }
        if self.cache_failed {
            problems.push("사용량 기록을 저장하지 못했어요".into());
        }
        if wrote_cache || now - self.last_shared_write >= SHARED_EVERY_MS || now < self.last_shared_write {
            self.write_shared(now, wall);
        }

        let accounts = self.book.snapshot(now);
        let mut leads: Vec<Lead> = claude
            .leads
            .into_iter()
            .chain(codex.leads)
            .chain(agy_scan.leads)
            .chain(worker_leads)
            .filter(|l| l.cwd.as_deref().map(norm_path).as_deref() != Some(self.probe_dir_norm.as_str()))
            .collect();
        leads.sort_by(|a, b| rank(a.state).cmp(&rank(b.state)).then(b.updated_at.cmp(&a.updated_at)));

        let mut fleet_work = {
            let empty = (Vec::new(), HashMap::new());
            let (runs, paths) = slow_arc.as_ref().map(|s| (&s.0, &s.1)).unwrap_or((&empty.0, &empty.1));
            let prompts: Vec<crate::fleet::DetachPrompt> = runs
                .iter()
                .filter_map(|d| paths.get(&d.id)?.strip_prefix("ds-file:").map(|p| (p.to_string(), d.started_at, d.id.clone())))
                .collect();
            self.fleet.dispatches(now, &prompts, &claude.owners)
        };
        let fleet = {
            let agy = agy_scan.dispatches.iter().chain(&cw_dispatches).chain(&fleet_work);
            let slow = slow_arc.iter().flat_map(|s| s.0.iter().chain(&s.2));
            self.fleet.fleet(now, agy.chain(slow))
        };
        let at_host = |d: &mut Dispatch| {
            if let Some(sid) = d.from_lead.as_ref().and_then(|f| claude.hosts.get(f)) {
                d.from_lead = Some(sid.clone());
            }
        };
        fleet_work.iter_mut().for_each(at_host);
        // DeepSeek work started through detach_run.py is known by its detach record.
        let mut detached: Vec<Dispatch> = slow_arc
            .iter()
            .flat_map(|s| s.0.iter())
            .filter(|d| d.lane == Lane::DeepseekWorker && now - d.started_at < crate::harness::RECENT_MS)
            .cloned()
            .collect();
        detached.iter_mut().for_each(at_host);
        let history = fleet_history(fleet_work.iter().chain(&detached), now);
        if history != self.fleet_events {
            self.fleet_events = history;
            self.last_sig = None;
        }
        fleet_work.retain(|d| !(d.state.is_terminal() && now - d.ended_at.unwrap_or(d.started_at) > WORKER_DONE_VISIBLE_MS));

        let visible = |d: &&Dispatch| !(d.state.is_terminal() && now - d.ended_at.unwrap_or(d.started_at) > WORKER_DONE_VISIBLE_MS);
        let mut dispatches: Vec<Dispatch> = claude
            .dispatches
            .into_iter()
            .chain(codex.dispatches)
            .chain(agy_scan.dispatches.into_iter().filter(|d| visible(&d)))
            .chain(worker_subs)
            .chain(cw_dispatches.into_iter().filter(|d| visible(&d)))
            .chain(fleet_work)
            .collect();
        if let Some(s) = &slow_arc {
            dispatches.extend(s.0.iter().filter(visible).cloned());
            dispatches.extend(s.2.iter().filter(visible).cloned());
        }
        dispatches.iter_mut().for_each(at_host);
        let mut all_cw_launches = claude.launches;
        all_cw_launches.extend(agy_scan.cw_launches);
        link_cw_jobs(&mut dispatches, &all_cw_launches);
        if dispatches.iter().any(|d| d.lane == Lane::ClaudeWorker && d.from_lead.is_none()) {
            self.claude.backfill_cw_launches();
        }
        let empty_out_paths = HashMap::new();
        let out_paths = slow_arc.as_ref().map(|s| &s.1).unwrap_or(&empty_out_paths);
        let ambiguous_agy = link_agy_refs(&mut dispatches, &agy_scan.worker_refs, out_paths);
        let origin_sessions = dispatches.iter().filter_map(|d| d.from_lead.as_ref().map(|id| (d.id.clone(),id.clone()))).collect();
        let codex_reader = &self.codex;
        let home = self.paths.home.clone();
        let agy_reader = &self.antigravity;
        let titles = &mut self.titles;
        link_leads_inner(&mut dispatches, &leads, &ambiguous_agy, &mut |id| {
            if let Some(title) = codex_reader.title_of(id) {
                return Some(title);
            }
            titles
                .entry(id.to_string())
                .or_insert_with(|| closed_session_title(&home, id).or_else(|| agy_reader.title_of(id)))
                .clone()
        });
        let order = |s: DispatchState| match s {
            DispatchState::Running => 0,
            DispatchState::Queued => 1,
            _ => 2,
        };
        dispatches.sort_by(|a, b| order(a.state).cmp(&order(b.state)).then(b.started_at.cmp(&a.started_at)));
        dispatches.truncate(MAX_DISPATCHES);

        let mut seen = HashSet::new();
        let pro = self.pro_now.clone();
        let meters = dispatches
            .iter()
            .filter(|d| seen.insert(d.dest.key.clone()))
            .map(|d| if d.dest.lane == Lane::ClaudeWorker { Self::worker_meter(&d.dest, &worker_accounts, &dispatches) } else { Self::meter(&d.dest, &accounts, &dispatches, pro.as_ref()) })
            .collect();

        let gemini = self.gemini_accounts();
        let ais = self.ais_now.clone();
        let mut state = RelayState { channels: Vec::new(), origin_sessions, seq: 0, accounts, gemini, ais, worker_accounts, pro, leads, dispatches, meters, fleet, updated_at: steady, problems };
        let sig = signature(&state);
        if self.last_sig == Some(sig) && steady - self.last_emit < HEARTBEAT_MS {
            return None;
        }
        self.last_sig = Some(sig);
        self.last_emit = steady;
        self.state_seq = self.state_seq.wrapping_add(1);
        state.seq = self.state_seq;
        state.channels.clone_from(&self.channel_events);
        state.channels.extend_from_slice(&self.fleet_events);
        Some(state)
    }
}

fn state_word(s: DispatchState) -> &'static str {
    match s {
        DispatchState::Running => "running",
        DispatchState::Queued => "queued",
        DispatchState::Done => "done",
        DispatchState::QuotaStopped => "quota_stopped",
        DispatchState::Lost => "lost",
        DispatchState::Failed => "failed",
    }
}

/// The record lists of DeepSeek (`ds`) and of the API-style lanes (`api`), 12 hours back.
fn fleet_history<'a>(work: impl Iterator<Item = &'a Dispatch>, now: i64) -> Vec<ChannelEvent> {
    let mut rows: Vec<ChannelEvent> = work
        .filter(|d| d.started_at <= now.saturating_add(60_000))
        .map(|d| ChannelEvent {
            channel: if d.lane == Lane::DeepseekWorker { "ds" } else { "api" },
            source_id: d.from_lead.clone(),
            source_title: None,
            match_path: None,
            input_path: None,
            id: d.id.clone(),
            model: d.model.clone().unwrap_or_else(|| d.dest.label.clone()),
            node: match d.lane {
                Lane::OpenaiApi => Some("OpenAI API".into()),
                Lane::Vertex => Some("Vertex".into()),
                Lane::DotWorker => Some("개인 닷".into()),
                _ => d.dest.provider.clone(),
            },
            title: d.task.clone(),
            note: d.reason.clone(),
            state: state_word(d.state),
            started_at: d.started_at,
            ended_at: d.ended_at,
        })
        .collect();
    rows.sort_by(|a, b| b.started_at.cmp(&a.started_at).then_with(|| a.id.cmp(&b.id)));
    let mut settled = [0usize; 2];
    rows.retain(|r| {
        let n = &mut settled[usize::from(r.channel == "api")];
        *n += usize::from(!matches!(r.state, "running" | "queued"));
        matches!(r.state, "running" | "queued") || *n <= 96
    });
    rows
}

/// Keep active work and the latest 96 settled records per channel, without widening the live map.
fn channel_history(cos: &[Dispatch], mut ais: Vec<ChannelEvent>, now: i64) -> Vec<ChannelEvent> {
    let mut rows: Vec<_> = cos
        .iter()
        .filter(|d| d.lane == Lane::CosWebGpt && d.started_at <= now.saturating_add(60_000)
            && (!d.state.is_terminal() || d.started_at > now.saturating_sub(crate::harness::RECENT_MS)))
        .map(|d| ChannelEvent {
            channel: "cos",
            source_id: d.from_lead.clone(),
            source_title: None,
            match_path: None,
            input_path: None,
            id: d.id.clone(),
            model: d.model.clone().filter(|m| !m.is_empty()).unwrap_or_else(|| d.dest.label.clone()),
            node: d.dest.provider.clone(),
            title: None,
            note: None,
            started_at: d.started_at,
            ended_at: d.ended_at.filter(|end| *end >= d.started_at && *end <= now.saturating_add(60_000)),
            state: state_word(d.state),
        })
        .collect();
    for channel in [&mut rows, &mut ais] {
        channel.sort_by(|a, b| b.started_at.cmp(&a.started_at).then_with(|| a.id.cmp(&b.id)));
        let mut seen = HashSet::new();
        let mut settled = 0;
        channel.retain(|event| {
            if !seen.insert(event.id.clone()) {
                return false;
            }
            if matches!(event.state, "running" | "queued") {
                return true;
            }
            settled += 1;
            settled <= 96
        });
    }
    rows.extend(ais);
    rows
}

/// Fills in which lead a dispatch came from when the record did not say, by working folder.
/// VSM #24: when a dispatch explicitly names a recorded session ID that is now closed, preserve
/// that attribution in `from_hint` instead of misattributing it to another live session in the
/// same folder.
#[cfg(test)]
fn link_leads(dispatches: &mut [Dispatch], leads: &[Lead], title_of: &mut dyn FnMut(&str) -> Option<String>) {
    link_leads_inner(dispatches, leads, &HashSet::new(), title_of);
}

fn link_leads_inner(dispatches: &mut [Dispatch], leads: &[Lead], skip_cwd: &HashSet<String>, title_of: &mut dyn FnMut(&str) -> Option<String>) {
    let ids: HashSet<&str> = leads.iter().map(|l| l.id.as_str()).collect();
    let mut by_cwd: HashMap<String, Vec<&str>> = HashMap::new();
    for l in leads.iter().filter(|l| l.account.is_none()) {
        if let Some(c) = &l.cwd {
            by_cwd.entry(norm_path(c)).or_default().push(&l.id);
        }
    }
    for d in dispatches.iter_mut() {
        if d.from_lead.as_deref().map(|f| ids.contains(f)).unwrap_or(false) {
            continue;
        }
        let recorded = d.from_lead.take();
        if let Some(id) = recorded {
            d.from_hint = Some(match title_of(&id) {
                Some(t) => format!("{t} · 꺼진 세션"),
                None => format!("세션 {} · 꺼짐", id.trim_start_matches("local_").chars().take(8).collect::<String>()),
            });
            continue;
        }
        if skip_cwd.contains(&d.id) {
            continue;
        }
        let nearest = d.origin_cwd.as_deref().and_then(|c| {
            let c = norm_path(c);
            by_cwd.iter().filter(|(k, _)| c == **k || c.starts_with(&format!("{k}\\"))).max_by_key(|(k, _)| k.len())
        });
        if let Some((_, m)) = nearest.filter(|(_, m)| m.len() == 1) {
            d.from_lead = Some(m[0].to_string());
            continue;
        }
        d.from_hint = match nearest {
            Some((_, m)) => {
                let cwd = leads.iter().find(|l| l.id == m[0]).and_then(|l| l.cwd.as_deref()).unwrap_or_default();
                Some(format!("{} 폴더 세션 {}개 중 하나", cwd.trim_end_matches(['\\', '/']).rsplit(['\\', '/']).next().unwrap_or(cwd), m.len()))
            }
            None => d.from_hint.take(),
        };
    }
}

/// Title of a Claude session that is no longer running, from the name the app gave it
/// (`~/.claude/projects/<folder>/<id>/custom-title.json`).
fn closed_session_title(home: &std::path::Path, id: &str) -> Option<String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        return None;
    }
    let projects = home.join(".claude").join("projects");
    std::fs::read_dir(projects).ok()?.flatten().find_map(|e| match files::read_json(&e.path().join(id).join("custom-title.json")) {
        JsonRead::Ok(v) => v["customTitle"].as_str().map(|t| short(t.trim(), 40)).filter(|t| !t.is_empty()),
        _ => None,
    })
}

fn hash_f32<H: Hasher>(v: f32, h: &mut H) {
    v.to_bits().hash(h);
}

fn hash_account<H: Hasher>(a: &AccountUsage, h: &mut H) {
    a.vendor.hash(h);
    a.account_key.hash(h);
    a.account_label.hash(h);
    a.windows.len().hash(h);
    for w in &a.windows {
        w.label.hash(h);
        hash_f32(w.used_percent, h);
        w.resets_at.hash(h);
        w.reset_text.hash(h);
        w.reached.hash(h);
        w.observed_at.hash(h);
    }
    (a.source as u8).hash(h);
    a.observed_at.hash(h);
    a.switched_at.hash(h);
    a.note.hash(h);
}

fn hash_stop<H: Hasher>(s: &StopReason, h: &mut H) {
    match s {
        StopReason::Quota { resets_at, detail } => {
            0u8.hash(h);
            resets_at.hash(h);
            detail.hash(h);
        }
        StopReason::Vanished => 1u8.hash(h),
        StopReason::Silent { since } => {
            2u8.hash(h);
            since.hash(h);
        }
        StopReason::Error { detail } => {
            3u8.hash(h);
            detail.hash(h);
        }
    }
}

/// Zero-allocation structural hash of everything the window draws (excluding `updated_at` and `seq`).
/// Replaces `serde_json::to_string(&state)` on every tick (~100x faster, 0 heap allocations).
fn signature(s: &RelayState) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    s.origin_sessions.hash(&mut h);
    s.accounts.len().hash(&mut h);
    for a in &s.accounts {
        hash_account(a, &mut h);
    }
    s.gemini.agy.hash(&mut h);
    s.gemini.agy_signed_out.hash(&mut h);
    s.gemini.agy_switched_at.hash(&mut h);
    s.gemini.web.hash(&mut h);
    s.gemini.web_signed_out.hash(&mut h);
    s.gemini.web_switched_at.hash(&mut h);
    if let Some(ais) = &s.ais {
        1u8.hash(&mut h);
        ais.running.hash(&mut h);
        ais.last_at.hash(&mut h);
        ais.models.len().hash(&mut h);
        for m in &ais.models {
            m.model.hash(&mut h);
            m.label.hash(&mut h);
            m.sent_24h.hash(&mut h);
            m.refused_24h.hash(&mut h);
            (m.state as u8).hash(&mut h);
            m.last_outcome.hash(&mut h);
            m.last_at.hash(&mut h);
        }
    } else {
        0u8.hash(&mut h);
    }
    s.worker_accounts.len().hash(&mut h);
    for a in &s.worker_accounts {
        hash_account(a, &mut h);
    }
    if let Some(p) = &s.pro {
        1u8.hash(&mut h);
        p.used.hash(&mut h);
        p.cap.hash(&mut h);
        p.plan.hash(&mut h);
        p.since.hash(&mut h);
        p.resets_at.hash(&mut h);
    } else {
        0u8.hash(&mut h);
    }
    s.leads.len().hash(&mut h);
    for l in &s.leads {
        l.id.hash(&mut h);
        l.vendor.hash(&mut h);
        l.title.hash(&mut h);
        l.model.hash(&mut h);
        l.cwd.hash(&mut h);
        l.started_at.hash(&mut h);
        l.updated_at.hash(&mut h);
        (l.state as u8).hash(&mut h);
        if let Some(st) = &l.stop {
            1u8.hash(&mut h);
            hash_stop(st, &mut h);
        } else {
            0u8.hash(&mut h);
        }
        if let Some(a) = &l.activity {
            1u8.hash(&mut h);
            (a.kind as u8).hash(&mut h);
            a.label.hash(&mut h);
            a.started_at.hash(&mut h);
        } else {
            0u8.hash(&mut h);
        }
        l.steps.len().hash(&mut h);
        for st in &l.steps {
            (st.kind as u8).hash(&mut h);
            st.label.hash(&mut h);
            st.at.hash(&mut h);
        }
        l.account.hash(&mut h);
        l.busy_since.hash(&mut h);
    }
    s.dispatches.len().hash(&mut h);
    for d in &s.dispatches {
        d.id.hash(&mut h);
        d.from_lead.hash(&mut h);
        d.origin_cwd.hash(&mut h);
        d.lane.hash(&mut h);
        d.dest.key.hash(&mut h);
        d.dest.label.hash(&mut h);
        d.dest.lane.hash(&mut h);
        d.dest.vendor.hash(&mut h);
        d.dest.provider.hash(&mut h);
        d.model.hash(&mut h);
        d.effort.hash(&mut h);
        d.task.hash(&mut h);
        (d.state as u8).hash(&mut h);
        d.started_at.hash(&mut h);
        d.ended_at.hash(&mut h);
        d.reason.hash(&mut h);
        d.rerouted_from.hash(&mut h);
        d.tokens.hash(&mut h);
        d.from_hint.hash(&mut h);
    }
    s.meters.len().hash(&mut h);
    for m in &s.meters {
        m.dest_key.hash(&mut h);
        m.fraction.map(f32::to_bits).hash(&mut h);
        m.label.hash(&mut h);
        (m.level as u8).hash(&mut h);
    }
    s.fleet.rev.hash(&mut h);
    s.problems.hash(&mut h);
    h.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use crate::probe::FakeProbe;
    use crate::text::short_hash;
    use serde_json::json;

    fn engine(d: &TempDir) -> Engine {
        let home = d.path().to_path_buf();
        Engine::new(Paths { harness_root: home.join(".ai-harness"), data_dir: home.join("relay-data"), home }, false)
    }

    fn win(label: &str, used: f32) -> UsageWindow {
        UsageWindow { label: label.into(), used_percent: used, resets_at: None, reset_text: None, reached: false, observed_at: None }
    }

    fn claude_cfg(d: &TempDir, uuid: &str, name: &str) {
        d.write(".claude.json", &json!({"oauthAccount": {"accountUuid": uuid, "displayName": name, "organizationRateLimitTier": "default_claude_max_20x"}}).to_string());
    }

    #[test]
    fn claude_account_switch_clears_numbers_at_once() {
        let d = TempDir::new("eng-switch");
        claude_cfg(&d, "uuid-a", "A");
        let mut e = engine(&d);
        let t0 = 1_800_000_000_000;
        e.tick(t0, &FakeProbe::default());
        let key_a = short_hash("uuid-a");
        assert_eq!(e.book.account_key(Vendor::Claude).as_deref(), Some(key_a.as_str()));
        assert!(e.book.offer(Vendor::Claude, Some(&key_a), vec![win("주간", 91.0)], t0 + 10));
        let s = e.tick(t0 + 1_000, &FakeProbe::default()).expect("numbers changed");
        assert_eq!(s.accounts[0].windows[0].used_percent, 91.0);

        claude_cfg(&d, "uuid-b-longer", "B");
        let s = e.tick(t0 + 5_000, &FakeProbe::default()).expect("account changed");
        let c = &s.accounts[0];
        assert!(c.windows.is_empty(), "old account's numbers must not stay");
        assert_eq!(c.source, UsageSource::Checking);
        assert_eq!(c.switched_at, Some(t0 + 5_000));
        assert!(c.account_label.contains('B'));
        // A late answer for the old account is thrown away.
        assert!(!e.book.offer(Vendor::Claude, Some(&key_a), vec![win("주간", 91.0)], t0 + 6_000));
    }

    #[test]
    fn codex_login_change_hides_numbers_until_confirmed() {
        let d = TempDir::new("eng-codex");
        d.write(".codex/auth.json", "first");
        let mut e = engine(&d);
        let t0 = 1_800_000_000_000;
        e.tick(t0, &FakeProbe::default());
        assert!(e.book.offer(Vendor::Openai, None, vec![win("5시간", 40.0)], t0 + 10));
        assert_eq!(e.tick(t0 + 1_000, &FakeProbe::default()).unwrap().accounts[1].windows.len(), 1);
        d.write(".codex/auth.json", "second login");
        let s = e.tick(t0 + 2_000, &FakeProbe::default()).unwrap();
        assert!(s.accounts[1].windows.is_empty());
        assert_eq!(s.accounts[1].source, UsageSource::Checking);
        // A rollout reading from before the change is refused; a newer one is accepted.
        assert!(!e.book.offer(Vendor::Openai, None, vec![win("5시간", 40.0)], t0 + 1_500));
        assert!(e.book.offer(Vendor::Openai, None, vec![win("5시간", 3.0)], t0 + 2_500));
    }

    #[test]
    fn empty_cost_table_points_to_login() {
        let out = "Total cost:            $0.0000\nTotal duration (API):  0s\nUsage:                 0 input, 0 output";
        assert!(claude_empty_note(out).contains("/login"));
        assert!(claude_empty_note("Failed to authenticate: OAuth session expired").contains("/login"));
    }

    #[test]
    fn claude_login_file_change_keeps_numbers_on_screen() {
        let d = TempDir::new("eng-claude-login");
        claude_cfg(&d, "uuid-a", "A");
        d.write(".claude/.credentials.json", "old");
        let mut e = engine(&d);
        let t0 = 1_800_000_000_000;
        e.tick(t0, &FakeProbe::default());
        assert!(e.book.offer(Vendor::Claude, Some(&short_hash("uuid-a")), vec![win("주간", 20.0)], t0 + 10));
        e.tick(t0 + 1_000, &FakeProbe::default());
        // A token refresh rewrites the file; the numbers must not blink away.
        d.write(".claude/.credentials.json", "refreshed token");
        let s = e.tick(t0 + 2_000, &FakeProbe::default());
        if let Some(s) = s {
            assert_eq!(s.accounts[0].windows.len(), 1);
        }
        assert_eq!(e.claude_login, Some(files::stamp(&d.path().join(".claude/.credentials.json"))));
    }

    #[test]
    fn emits_on_change_and_heartbeat_only() {
        let d = TempDir::new("eng-emit");
        let mut e = engine(&d);
        let t0 = 1_800_000_000_000;
        assert!(e.tick(t0, &FakeProbe::default()).is_some());
        assert!(e.tick(t0 + 1_000, &FakeProbe::default()).is_none());
        assert!(e.tick(t0 + HEARTBEAT_MS + 1, &FakeProbe::default()).is_some());
    }

    #[test]
    fn clock_set_back_does_not_move_time_backwards() {
        let d = TempDir::new("eng-clock");
        let mut e = engine(&d);
        let t0 = 1_800_000_000_000;
        let s = e.tick(t0, &FakeProbe::default()).unwrap();
        assert_eq!(s.updated_at, t0);
        let s = e.tick(t0 - 3_600_000 + HEARTBEAT_MS * 2, &FakeProbe::default());
        if let Some(s) = s {
            assert!(s.updated_at >= t0);
        }
    }

    #[test]
    fn clock_set_back_keeps_reading_workers_in_the_new_time() {
        let d = TempDir::new("eng-clock-workers");
        let mut e = engine(&d);
        // Real time: worker folders are found by their (real) modification time.
        let t0 = crate::time::now_ms();
        e.tick(t0, &FakeProbe::default());
        // The clock goes back an hour; a worker then starts and beats in the new time.
        let back = t0 - 3_600_000;
        let iso = crate::time::tests_support::iso;
        d.write(".ai-harness/operations/op-x/operation.json", &json!({"operation_id": "op-x", "created_at": iso(back - 60_000)}).to_string());
        d.write(".ai-harness/operations/op-x/native/launcher-out.txt", "");
        d.write(".ai-harness/operations/op-x/native/launcher-out.txt.status.json", &json!({"state": "running", "heartbeat": iso(back), "supervisor_pid": 4}).to_string());
        let probe = FakeProbe::default().with(4, crate::probe::Proc::Unknown);
        let s = e.tick(back, &probe).expect("worker appeared");
        let op = s.dispatches.iter().find(|x| x.id == "op-x").expect("worker scanned after the clock went back");
        assert_eq!(op.state, DispatchState::Running);
    }

    #[test]
    fn usage_survives_restart_as_cached_and_cache_is_outside_project() {
        let d = TempDir::new("eng-cache");
        claude_cfg(&d, "uuid-a", "A");
        let t0 = crate::time::now_ms();
        {
            let mut e = engine(&d);
            e.tick(t0, &FakeProbe::default());
            e.book.offer(Vendor::Claude, Some(&short_hash("uuid-a")), vec![win("5시간", 33.0)], t0);
            e.tick(t0 + CACHE_MIN_GAP_MS + 1, &FakeProbe::default());
            assert!(d.path().join("relay-data").join("usage-cache.json").exists());
        }
        let mut e = engine(&d);
        let s = e.tick(t0 + 20_000, &FakeProbe::default()).unwrap();
        assert_eq!(s.accounts[0].source, UsageSource::Cached);
        assert_eq!(s.accounts[0].windows[0].used_percent, 33.0);
    }

    #[test]
    fn shared_copy_has_cache_content_and_antigravity_block() {
        let d = TempDir::new("eng-shared");
        claude_cfg(&d, "uuid-a", "A");
        d.write(".ai-harness/work/gemini-worker/receipts/r1.json", &json!({"model": "gemini-4-argon-medium", "stderr_tail": "RESOURCE_EXHAUSTED: quota reached. Resets in 2h0m0s"}).to_string());
        let t0 = crate::time::now_ms();
        let mut e = engine(&d);
        e.tick(t0, &FakeProbe::default());
        e.book.set_account(Vendor::Openai, &usage::AccountId { key: "k".into(), label: "OpenAI".into() }, t0);
        e.book.offer(Vendor::Openai, Some("k"), vec![win("5시간", 12.0)], t0);
        e.tick(t0 + CACHE_MIN_GAP_MS + 1, &FakeProbe::default());
        let path = d.path().join(".ai-harness/state/relay/usage.json");
        let JsonRead::Ok(v) = files::read_json(&path) else { panic!("shared copy missing") };
        assert_eq!(v["vendors"]["openai"]["windows"][0]["used"], 12.0);
        assert_eq!(v["written_at"], t0 + CACHE_MIN_GAP_MS + 1);
        let ag = &v["antigravity"];
        assert_eq!(ag["blocked"], true);
        assert!(ag["resets_at"].as_i64().unwrap() > t0 + 3_600_000);
        // The old cache stays where it was.
        assert!(d.path().join("relay-data/usage-cache.json").exists());
        // With nothing new, it is still rewritten within a minute.
        std::fs::remove_file(&path).unwrap();
        e.tick(t0 + CACHE_MIN_GAP_MS + 2_000, &FakeProbe::default());
        assert!(!path.exists());
        e.tick(t0 + CACHE_MIN_GAP_MS + 1 + SHARED_EVERY_MS, &FakeProbe::default());
        assert!(path.exists());
    }

    #[test]
    fn google_shows_antigravity_first_then_web_and_drops_stops_the_probe_answered() {
        let d = TempDir::new("eng-google");
        let t0 = crate::time::now_ms();
        d.write(".ai-harness/state/gemini-web/usage.json", &json!({"observedMs": t0 - 60_000, "fiveHour": {"used": 40, "resetsAt": t0 + 3_600_000}, "weekly": {"used": 34, "resetsAt": t0 + 86_400_000}}).to_string());
        d.write(".ai-harness/work/gemini-worker/receipts/r1.json", &json!({"model": "gemini-4-argon-medium", "stderr_tail": "RESOURCE_EXHAUSTED: quota reached. Resets in 2h0m0s"}).to_string());
        let mut e = engine(&d);
        // The probe answered before the worker hit the limit: the stop shows too.
        e.agy = Some((t0 - 60_000, vec![win("5시간", 10.0), win("주간 · Argon", 50.0)]));
        let s = e.tick(t0, &FakeProbe::default()).unwrap();
        let g = &s.accounts[2];
        let labels: Vec<&str> = g.windows.iter().map(|w| w.label.as_str()).collect();
        assert_eq!(labels, ["5시간", "주간 · Argon", "막힘 · Gemini 4 Argon medium", "웹 5시간", "웹 주간"]);
        assert_eq!((g.source, g.observed_at), (UsageSource::Live, t0 - 60_000));
        assert_eq!(g.windows[3].observed_at, Some(t0 - 60_000), "web rows keep their own read time");
        // A newer probe answer replaces the stop.
        e.agy = Some((t0 + 5_000, vec![win("5시간", 12.0), UsageWindow { reached: true, ..win("주간 · Argon", 100.0) }]));
        let s = e.tick(t0 + SLOW_EVERY_MS + 1, &FakeProbe::default()).unwrap();
        let labels: Vec<&str> = s.accounts[2].windows.iter().map(|w| w.label.as_str()).collect();
        assert_eq!(labels, ["5시간", "주간 · Argon", "웹 5시간", "웹 주간"]);
        // The map meter for an Argon worker reads Antigravity, never web Gemini.
        let dest = Destination { key: "agy:gemini-4-argon-medium".into(), label: "Argon".into(), lane: Lane::Antigravity, vendor: Some(Vendor::Google), provider: None };
        assert_eq!(Engine::meter(&dest, &s.accounts, &[], None).label, "한도 소진");
        let web_dest = Destination { key: "gweb:argon".into(), label: "웹".into(), lane: Lane::WebGemini, vendor: Some(Vendor::Google), provider: None };
        assert_eq!(Engine::meter(&web_dest, &s.accounts, &[], None).label, "웹 5시간 40%");
        // The hook's copy says Argon is blocked.
        e.tick(t0 + CACHE_MIN_GAP_MS + SHARED_EVERY_MS, &FakeProbe::default());
        let JsonRead::Ok(v) = files::read_json(&d.path().join(".ai-harness/state/relay/usage.json")) else { panic!("shared copy missing") };
        assert_eq!(v["antigravity"]["blocked"], true);
        assert_eq!(v["web_gemini"]["windows"][0]["used"], 40.0);
    }

    #[test]
    fn untouched_claude_gpt_bucket_does_not_speak_for_an_argon_worker() {
        let acc = AccountUsage { vendor: Vendor::Google, account_key: GOOGLE_KEY.into(), account_label: String::new(), windows: vec![win("5시간", 5.0), win("주간 · Claude·GPT", 90.0)], source: UsageSource::Live, observed_at: 1, switched_at: None, note: None };
        let argon = Destination { key: "agy:gemini-4-argon-high".into(), label: "Argon".into(), lane: Lane::Antigravity, vendor: Some(Vendor::Google), provider: None };
        assert_eq!(Engine::meter(&argon, std::slice::from_ref(&acc), &[], None).label, "5시간 5%");
        let claude = Destination { key: "agy:claude-opus".into(), ..argon };
        assert_eq!(Engine::meter(&claude, std::slice::from_ref(&acc), &[], None).label, "주간 · Claude·GPT 90%");
    }

    fn agy_log(d: &TempDir, name: &str, text: &str) {
        d.write(&format!(".gemini/antigravity-cli/log/{name}"), text);
    }

    fn agy_answer(five_hour_left: f64) -> String {
        json!({"status": "SUCCESS", "command": {"data": {"groups": [{"name": "Gemini", "buckets": [
            {"id": "gemini-5h", "window": "5h", "remaining_fraction": five_hour_left, "reset_time": "2027-01-15T10:00:00Z"}]}]}}})
        .to_string()
    }

    #[test]
    fn antigravity_account_switch_in_the_run_logs_clears_old_numbers_and_late_answers() {
        let d = TempDir::new("eng-agy-switch");
        agy_log(&d, "cli-20261126_135519.log", "I1126 auth.go:157] ChainedAuth: authenticated via keyring\nI1126 server_oauth.go:226] OAuth: authenticated successfully as old@example.com\n");
        let mut e = engine(&d);
        let t0 = 1_800_000_000_000;
        e.tick(t0, &FakeProbe::default());
        let old_key = e.book.account_key(Vendor::Google).expect("named by the log");
        assert!(old_key.starts_with("agy:"), "{old_key}");
        let gen1 = e.google_gen;
        e.apply_probe(ProbeResult::Agy { gen: gen1, started_ms: t0, finished_ms: t0 + 1_000, output: Ok(agy_answer(0.0)) }, t0 + 1_000);
        let s = e.tick(t0 + 4_000, &FakeProbe::default()).unwrap();
        let g = s.accounts.iter().find(|a| a.vendor == Vendor::Google).unwrap();
        assert!(g.windows.iter().any(|w| w.label == "5시간" && w.reached), "old account used up: {:?}", g.windows);

        // The user signs in to another account; the next agy run (any session's) logs it.
        agy_log(&d, "cli-20261126_141859.log", "I1126 server_oauth.go:226] OAuth: authenticated successfully as New.Person@example.com\n");
        let t1 = t0 + 8_000;
        let s = e.tick(t1, &FakeProbe::default()).unwrap();
        let g = s.accounts.iter().find(|a| a.vendor == Vendor::Google).unwrap();
        assert_ne!(g.account_key, old_key);
        assert!(g.windows.is_empty(), "old account's 소진 must go at once: {:?}", g.windows);
        assert_eq!(g.switched_at, Some(t1));
        assert_eq!(s.gemini.agy.as_deref(), Some(crate::text::mask_email("New.Person@example.com").as_str()));
        assert_eq!(s.gemini.agy_switched_at, Some(t1));

        // A read that started before the switch (stale gen & time) is the old account's: dropped.
        e.apply_probe(ProbeResult::Agy { gen: gen1, started_ms: t1 - 30_000, finished_ms: t1 + 2_000, output: Ok(agy_answer(0.0)) }, t1 + 2_000);
        assert!(e.agy.is_none());
        // A read started after it is the new account's.
        let gen2 = e.google_gen;
        assert_ne!(gen2, gen1);
        e.apply_probe(ProbeResult::Agy { gen: gen2, started_ms: t1 + 1_000, finished_ms: t1 + 60_000, output: Ok(agy_answer(0.9)) }, t1 + 60_000);
        let s = e.tick(t1 + 61_000, &FakeProbe::default()).unwrap();
        let g = s.accounts.iter().find(|a| a.vendor == Vendor::Google).unwrap();
        let five = g.windows.iter().find(|w| w.label == "5시간").expect("new numbers");
        assert!(!five.reached && (five.used_percent - 10.0).abs() < 0.01, "{five:?}");
    }

    #[test]
    fn antigravity_sign_out_clears_numbers_and_old_worker_stops_do_not_come_back() {
        let d = TempDir::new("eng-agy-out");
        agy_log(&d, "cli-20261126_135519.log", "OAuth: authenticated successfully as a@example.com\n");
        let mut e = engine(&d);
        let t0 = 1_800_000_000_000;
        e.tick(t0, &FakeProbe::default());
        let gen = e.google_gen;
        e.apply_probe(ProbeResult::Agy { gen, started_ms: t0, finished_ms: t0 + 1, output: Ok(agy_answer(0.5)) }, t0 + 1);
        // A run that ended without signing in (its log has long stopped changing).
        agy_log(&d, "cli-20261126_141521.log", "silent auth failed\nW1126 rpcs_plugin_auth.go:110] cannot get the signed-in user: error getting token source: You are not logged into Antigravity.\nE1126 printmode.go:483] Print mode: auth timed out\n");
        let t1 = t0 + 5_000;
        let s = e.tick(t1, &FakeProbe::default()).unwrap();
        let g = s.accounts.iter().find(|a| a.vendor == Vendor::Google).unwrap();
        assert!(g.windows.is_empty());
        assert!(s.gemini.agy_signed_out);
        assert!(g.note.as_deref().unwrap_or("").contains("로그아웃"));
        // A worker's quota stop from before the sign-out stays off the screen; a later one shows.
        let stop = |at: i64| (at, UsageWindow { label: "막힘 · Argon".into(), used_percent: 100.0, resets_at: Some(t1 + 3_600_000), reset_text: None, reached: true, observed_at: None });
        e.offer_google(&[stop(t1 - 1)], &[], t1 + 1);
        assert!(e.book.windows(Vendor::Google).is_empty());
        e.offer_google(&[stop(t1 + 10)], &[], t1 + 11);
        assert_eq!(e.book.windows(Vendor::Google).len(), 1);
    }

    #[test]
    fn a_cache_without_a_named_antigravity_account_is_named_not_cleared() {
        let d = TempDir::new("eng-agy-legacy");
        d.write("relay-data/usage-cache.json", &json!({"version": 1, "vendors": {"google": {"key": "agy", "label": "Gemini · 안티그래비티·웹", "observed_at": 1_799_999_000_000_i64, "windows": [{"label": "5시간", "used": 12.0, "resets_at": null, "reset_text": null, "reached": false, "observed_at": null}]}}}).to_string());
        agy_log(&d, "cli-20261126_135519.log", "OAuth: authenticated successfully as a@example.com\n");
        let mut e = engine(&d);
        let s = e.tick(1_800_000_000_000, &FakeProbe::default()).unwrap();
        let g = s.accounts.iter().find(|a| a.vendor == Vendor::Google).unwrap();
        assert!(g.account_key.starts_with("agy:"));
        assert_eq!(g.windows.len(), 1, "kept as the last value until the next read");
        assert_eq!(g.switched_at, None, "not shown as a switch");
    }

    #[test]
    fn web_numbers_of_the_lane_chromes_previous_google_account_are_hidden() {
        let d = TempDir::new("eng-web-switch");
        let prefs = |gaia: &str, email: &str| json!({"account_info": [{"gaia": gaia, "email": email, "account_id": gaia}]}).to_string();
        d.write(".ai-harness/state/gemini-web/chrome-profile/Default/Preferences", &prefs("111", "one@example.com"));
        let t0 = 1_800_000_000_000;
        d.write(".ai-harness/state/gemini-web/usage.json", &json!({"observedMs": t0 - 60_000, "fiveHour": {"used": 40, "resetsAt": t0 + 3_600_000}}).to_string());
        let mut e = engine(&d);
        let s = e.tick(t0, &FakeProbe::default()).unwrap();
        let g = s.accounts.iter().find(|a| a.vendor == Vendor::Google).unwrap();
        assert!(g.windows.iter().any(|w| w.label == "웹 5시간"), "first account seen: nothing hidden");
        assert_eq!(s.gemini.web.as_deref(), Some(crate::text::mask_email("one@example.com").as_str()));
        // The user signs the lane's Chrome in to another Google account.
        d.write(".ai-harness/state/gemini-web/chrome-profile/Default/Preferences", &prefs("222", "two@example.com"));
        let t1 = t0 + 4_000;
        let s = e.tick(t1, &FakeProbe::default()).unwrap();
        let g = s.accounts.iter().find(|a| a.vendor == Vendor::Google).unwrap();
        assert!(!g.windows.iter().any(|w| w.label.starts_with('웹')), "{:?}", g.windows);
        assert_eq!(s.gemini.web_switched_at, Some(t1));
        // A restart remembers the switch.
        let mut e2 = engine(&d);
        let s = e2.tick(t1 + 1_000, &FakeProbe::default()).unwrap();
        let g = s.accounts.iter().find(|a| a.vendor == Vendor::Google).unwrap();
        assert!(!g.windows.iter().any(|w| w.label.starts_with('웹')));
        // The next web use reads the new account's page.
        d.write(".ai-harness/state/gemini-web/usage.json", &json!({"observedMs": t1 + 5_000, "fiveHour": {"used": 3, "resetsAt": t1 + 3_600_000}}).to_string());
        let s = e2.tick(t1 + 9_000, &FakeProbe::default()).unwrap();
        let g = s.accounts.iter().find(|a| a.vendor == Vendor::Google).unwrap();
        assert!(g.windows.iter().any(|w| w.label == "웹 5시간" && (w.used_percent - 3.0).abs() < 0.01), "{:?}", g.windows);
    }

    #[test]
    fn damaged_cache_is_ignored() {
        let d = TempDir::new("eng-badcache");
        d.write("relay-data/usage-cache.json", "{\"version\": 1, \"vendors\": {\"claude\": {\"key\": 5");
        let mut e = engine(&d);
        let s = e.tick(1_800_000_000_000, &FakeProbe::default()).unwrap();
        assert!(s.accounts.iter().all(|a| a.windows.is_empty()));
    }

    fn lead(id: &str, cwd: &str) -> Lead {
        Lead { id: id.into(), vendor: Vendor::Claude, title: id.into(), model: None, cwd: Some(cwd.into()), started_at: 0, updated_at: 0, state: LeadState::Working, stop: None, activity: None, steps: vec![], account: None, busy_since: None }
    }

    #[test]
    fn history_keeps_active_cos_beyond_the_cap_without_copying_tasks() {
        let now = 100_000_000;
        let mut jobs = vec![dispatch(None, "private-folder")];
        for i in 0..102 {
            let mut d = dispatch(None, "private-folder");
            d.id = format!("cos-{i}");
            d.lane = Lane::CosWebGpt;
            d.dest.provider = Some("oldlap".into());
            d.task = Some("private-request".into());
            d.started_at = now - i;
            d.state = if i == 101 { DispatchState::Running } else { DispatchState::Done };
            jobs.push(d);
        }
        jobs.push(jobs[1].clone());
        let events = channel_history(&jobs, Vec::new(), now);
        assert_eq!(events.len(), 97);
        assert!(events.iter().any(|r| r.id == "cos-101" && r.state == "running"));
        assert_eq!(events[0].node.as_deref(), Some("oldlap"));
        assert!(!serde_json::to_string(&events).unwrap().contains("private-"));
    }

    fn dispatch(from: Option<&str>, cwd: &str) -> Dispatch {
        Dispatch {
            id: "d".into(),
            from_lead: from.map(str::to_string),
            origin_cwd: Some(cwd.into()),
            lane: Lane::DeepseekWorker,
            dest: Destination { key: "ds:river2".into(), label: "River 2".into(), lane: Lane::DeepseekWorker, vendor: None, provider: Some("River 2".into()) },
            model: None,
            effort: None,
            task: None,
            state: DispatchState::Running,
            started_at: 0,
            ended_at: None,
            reason: None,
            rerouted_from: None,
            from_hint: None,
            tokens: None,
        }
    }

    #[test]
    fn dispatch_linking_by_folder_only_when_unambiguous() {
        let leads = vec![lead("a", "C:\\work\\game"), lead("b", "C:\\work\\desk"), lead("c", "C:\\work\\desk")];
        let mut ds = vec![dispatch(None, "c:/work/game/"), dispatch(None, "C:\\work\\desk"), dispatch(Some("gone"), "C:\\nowhere"), dispatch(Some("b"), "C:\\x")];
        link_leads(&mut ds, &leads, &mut |_| None);
        assert_eq!(ds[0].from_lead.as_deref(), Some("a"));
        assert_eq!(ds[1].from_lead, None, "two sessions in one folder: no guess");
        assert_eq!(ds[2].from_lead, None, "lead no longer visible");
        assert_eq!(ds[3].from_lead.as_deref(), Some("b"));
        // Started from a folder under a session's folder: that session.
        let mut sub = vec![dispatch(None, "C:\\work\\game\\lanes\\pro"), dispatch(None, "C:\\work\\gamex"), dispatch(None, "C:\\work\\desk\\sub")];
        link_leads(&mut sub, &leads, &mut |_| None);
        assert_eq!(sub[0].from_lead.as_deref(), Some("a"));
        assert_eq!(sub[1].from_lead, None, "a name that merely starts the same is not a parent folder");
        assert_eq!(sub[2].from_lead, None, "two sessions above it: no guess");
    }

    #[test]
    fn unlinked_dispatch_says_who_sent_it() {
        // 2026-10-30: Codex workers recorded a GAME session that had since closed, and six GAME
        // sessions shared the folder, so the window only said "어느 세션인지 모름".
        let d = TempDir::new("eng-hint");
        d.write(".claude/projects/C--game/feeb8f74-6900/custom-title.json", r#"{"customTitle":"항성헌장 3D 함선 이어가기"}"#);
        let leads = vec![lead("b", "C:\\work\\desk"), lead("c", "C:\\work\\desk")];
        let mut ds = vec![dispatch(Some("feeb8f74-6900"), "C:\\work\\desk\\ship"), dispatch(Some("0123456789ab"), "C:\\nowhere"), dispatch(None, "C:\\work\\desk\\ship"), dispatch(None, "C:\\nowhere")];
        link_leads(&mut ds, &leads, &mut |id| closed_session_title(d.path(), id));
        assert!(ds.iter().all(|x| x.from_lead.is_none()));
        assert_eq!(ds[0].from_hint.as_deref(), Some("항성헌장 3D 함선 이어가기 · 꺼진 세션"));
        assert_eq!(ds[1].from_hint.as_deref(), Some("세션 01234567 · 꺼짐"));
        assert_eq!(ds[2].from_hint.as_deref(), Some("desk 폴더 세션 2개 중 하나"));
        assert_eq!(ds[3].from_hint, None);
        // VSM #24: an explicitly recorded closed session ID must NOT be misattributed to a different
        // live session that happens to sit in the same folder.
        let mut one = vec![dispatch(Some("gone"), "C:\\work\\game")];
        link_leads(&mut one, &[lead("a", "C:\\work\\game")], &mut |_| None);
        assert_eq!((one[0].from_lead.as_deref(), one[0].from_hint.as_deref()), (None, Some("세션 gone · 꺼짐")));
    }

    #[test]
    fn vsm_codex_gen_and_web_signout_and_seq() {
        let d = TempDir::new("eng-vsm");
        d.write(".codex/auth.json", "acct-a");
        d.write(".ai-harness/state/gemini-web/chrome-profile/Default/Preferences", r#"{"account_info":[{"gaia":"g1","email":"a@example.com"}]}"#);
        let mut e = engine(&d);
        let t0 = crate::time::now_ms();
        let s1 = e.tick(t0, &FakeProbe::default()).unwrap();
        assert_eq!(s1.seq, 1);
        assert_eq!(s1.gemini.web.as_deref(), Some("a…@example.com"));
        assert!(!s1.gemini.web_signed_out);

        // Codex login changes -> generation advances, late reply from old gen is rejected (VSM #05).
        let old_gen = e.codex_gen;
        d.write(".codex/auth.json", "acct-b-changed");
        let s2 = e.tick(t0 + 1_000, &FakeProbe::default()).unwrap();
        assert!(s2.seq > s1.seq);
        assert!(e.codex_gen > old_gen);
        e.apply_probe(
            ProbeResult::Codex {
                gen: old_gen,
                finished_ms: t0 + 1_500,
                output: Ok(json!({"rateLimits":{"planType":"pro","primary":{"usedPercent":99,"windowDurationMins":300}}})),
            },
            t0 + 1_500,
        );
        assert!(!e.book.has_numbers(Vendor::Openai), "stale gen codex probe must be dropped");

        // Chrome signs out (`account_info: []`) -> web_signed_out becomes true (VSM #15).
        d.write(".ai-harness/state/gemini-web/chrome-profile/Default/Preferences", r#"{"account_info":[]}"#);
        let s3 = e.tick(t0 + 5_000, &FakeProbe::default()).unwrap();
        assert!(s3.gemini.web_signed_out);
        assert_eq!(s3.gemini.web, None);
    }

    #[test]
    fn meter_for_balance_lane_is_empty_not_zero() {
        let d = dispatch(None, "x");
        let m = Engine::meter(&d.dest, &[], std::slice::from_ref(&d), None);
        assert_eq!(m.fraction, None);
        let mut stopped = d.clone();
        stopped.state = DispatchState::QuotaStopped;
        let m = Engine::meter(&stopped.dest, &[], std::slice::from_ref(&stopped), None);
        assert_eq!(m.level, Level::Bad);
    }

    #[test]
    fn web_pro_meter_shows_the_count_not_codex_percent() {
        let pro = ProCount { used: 3, cap: Some(50), plan: None, since: 0, resets_at: 1 };
        let mut d = dispatch(None, "x");
        d.lane = Lane::CosWebGpt;
        d.dest = Destination { key: "cos:gpt-6-pro".into(), label: "GPT-6 Pro · 웹".into(), lane: Lane::CosWebGpt, vendor: Some(Vendor::Openai), provider: None };
        let codex = AccountUsage { vendor: Vendor::Openai, account_key: "k".into(), account_label: "OpenAI".into(), windows: vec![win("주간", 88.0)], source: UsageSource::Live, observed_at: 1, switched_at: None, note: None };
        let m = Engine::meter(&d.dest, std::slice::from_ref(&codex), std::slice::from_ref(&d), Some(&pro));
        assert_eq!((m.label.as_str(), m.fraction, m.level), ("웹 Pro 3/50", Some(0.06), Level::Ok));
        // Sol through the same inbox keeps the old reading.
        d.dest.key = "cos:gpt-6-thinking".into();
        assert_eq!(Engine::meter(&d.dest, std::slice::from_ref(&codex), std::slice::from_ref(&d), Some(&pro)).label, "주간 88%");
        // A plan with GPT-6 Pro but no known cap (Pro 500): the count alone, no fraction.
        d.dest.key = "cos:gpt-6-pro".into();
        let open = ProCount { cap: None, plan: Some("Pro 500".into()), ..pro };
        let m = Engine::meter(&d.dest, std::slice::from_ref(&codex), std::slice::from_ref(&d), Some(&open));
        assert_eq!((m.label.as_str(), m.fraction), ("웹 Pro 3회", None));
    }

    fn worker_lead(id: &str, cwd: &str) -> Lead {
        Lead { account: Some("worker2".into()), ..lead(id, cwd) }
    }

    #[test]
    fn a_worker_session_is_never_the_sender_by_folder() {
        // The only session in the run's folder is a claude-worker working there: the sender is
        // the main session one folder up, never the worker itself.
        let leads = vec![lead("m", "C:\\work\\contest"), worker_lead("w", "C:\\work\\contest\\ppt")];
        let mut ds = vec![dispatch(None, "C:\\work\\contest\\ppt")];
        link_leads(&mut ds, &leads, &mut |_| None);
        assert_eq!(ds[0].from_lead.as_deref(), Some("m"));
        // Nine workers in one folder are not "one of nine sessions" there.
        let leads = vec![worker_lead("w1", "C:\\VOC"), worker_lead("w2", "C:\\VOC")];
        let mut ds = vec![dispatch(None, "C:\\VOC")];
        link_leads(&mut ds, &leads, &mut |_| None);
        assert_eq!(ds[0].from_lead, None);
        assert_eq!(ds[0].from_hint, None);
    }

    fn cw_job(id: &str, started_at: i64) -> Dispatch {
        let job = crate::claude_worker::JobInfo { id: id.into(), name: Some("voc-R1".into()), session_id: None, account: "worker2".into(), cwd: Some("C:\\VOC".into()), model: Some("opus".into()), effort: None, created_ms: started_at };
        crate::claude_worker::to_dispatch(&job, (DispatchState::Running, None, None))
    }

    fn launch(job: &str, session: &str, asked_at: i64, answered_at: i64) -> CwLaunch {
        CwLaunch { job: job.into(), session: session.into(), asked_at, answered_at }
    }

    #[test]
    fn worker_job_is_linked_to_the_call_that_created_it() {
        let t0 = 1_800_000_000_000;
        let mut ds = vec![cw_job("cw-1", t0)];
        // Session B only printed the id later (`claude-worker list`): it did not start the job.
        link_cw_jobs(&mut ds, &[launch("cw-1", "A", t0 - 3_000, t0 + 2_000), launch("cw-1", "B", t0 + 600_000, t0 + 601_000)]);
        assert_eq!(ds[0].from_lead.as_deref(), Some("A"));
        assert_eq!(ds[0].from_hint, None);
        // Two sessions both running a call at creation time: unknown, not a guess.
        let mut ds = vec![cw_job("cw-1", t0)];
        link_cw_jobs(&mut ds, &[launch("cw-1", "A", t0 - 3_000, t0 + 2_000), launch("cw-1", "B", t0 - 1_000, t0 + 1_000)]);
        assert_eq!(ds[0].from_lead, None);
        // No launch seen: the job keeps saying who is unknown and where it works.
        let mut ds = vec![cw_job("cw-2", t0)];
        link_cw_jobs(&mut ds, &[]);
        link_leads(&mut ds, &[lead("m", "C:\\elsewhere")], &mut |_| None);
        assert_eq!(ds[0].from_lead, None);
        assert_eq!(ds[0].from_hint.as_deref(), Some("보낸 세션 기록 없음 · VOC 작업"));
    }

    #[test]
    fn worker_meter_uses_the_worker_account_not_the_main_login() {
        let w = crate::claude_worker::parse_limits(&json!({"last": {"unifiedWindows": {"five_hour": {"resetsAt": 4_000_000_000i64, "utilization": 0.16}, "seven_day": {"resetsAt": 4_000_000_000i64, "utilization": 0.03}}}}));
        let worker = crate::claude_worker::account_usage("worker2", Some(&w), 1_000, 2_000);
        let d = cw_job("cw-1", 0);
        let m = Engine::worker_meter(&d.dest, std::slice::from_ref(&worker), std::slice::from_ref(&d));
        assert_eq!(m.label, "5시간 16%");
        // Hours later, every window has reset and no worker ran since: not "확인 중".
        let reset = crate::claude_worker::account_usage("worker2", Some(&w), 1_000, 4_000_000_000_001);
        let m = Engine::worker_meter(&d.dest, std::slice::from_ref(&reset), std::slice::from_ref(&d));
        assert_eq!((m.fraction, m.label.as_str()), (None, "초기화 지남 · 쓸 때 갱신"));
        // A worker account with no record yet: an empty ring, not the main login's numbers.
        let m =Engine::worker_meter(&d.dest, &[], std::slice::from_ref(&d));
        assert_eq!((m.fraction, m.label.as_str()), (None, "한도 기록 없음"));
        let mut stopped = d.clone();
        stopped.state = DispatchState::QuotaStopped;
        assert_eq!(Engine::worker_meter(&d.dest, &[], std::slice::from_ref(&stopped)).level, Level::Bad);
    }

    #[test]
    fn claude_worker_end_to_end_through_the_engine() {
        let d = TempDir::new("eng-cw");
        let now = crate::time::now_ms();
        let ft = |ms: i64| (ms + 11_644_473_600_000) as u64 * 10_000;
        let acct = d.path().join("acct-w2");
        let root = ".ai-harness/state/claude-worker";
        d.write(&format!("{root}/config.json"), &json!({"accounts": {"worker2": {"config_dir": acct.to_string_lossy()}}}).to_string());
        d.write(&format!("{root}/jobs/cw-20261103-1337-37b8/job.json"), &json!({"id": "cw-20261103-1337-37b8", "name": "voc-R1", "session_id": "w-1", "account": "worker2", "cwd": "C:\\VOC", "model": "opus", "effort": "high", "created_at": (now - 600_000) / 1000}).to_string());
        d.write(&format!("{root}/jobs/cw-20261103-1337-37b8/status.json"), &json!({"state": "Active", "supervisor": {"pid": 41644, "created": ft(now - 600_000)}, "heartbeat": now / 1000, "turn": 1}).to_string());
        d.write(&format!("{root}/accounts/worker2.limits.json"), &json!({"last": {"unifiedWindows": {"five_hour": {"resetsAt": (now + 3_600_000) / 1000, "utilization": 0.16}}}}).to_string());
        d.write("acct-w2/sessions/39072.json", &json!({"pid": 39072, "sessionId": "w-1", "cwd": "C:\\VOC", "startedAt": now - 600_000, "procStart": ft(now - 600_000).to_string(), "name": "voc-2024-2026-28", "status": "busy", "updatedAt": now - 600_000}).to_string());
        // The main session that launched it, with the launch inside its transcript.
        let scratch = "C:\\scratch";
        d.write(".claude/sessions/29784.json", &json!({"pid": 29784, "sessionId": "m-1", "cwd": scratch, "startedAt": now - 900_000, "procStart": ft(now - 900_000).to_string(), "status": "busy", "updatedAt": now}).to_string());
        let iso = crate::time::tests_support::iso;
        d.write(
            &format!(".claude/projects/{}/m-1.jsonl", crate::claude::project_dir_name(scratch)),
            &(json!({"type": "assistant", "timestamp": iso(now - 601_000), "message": {"content": [{"type": "tool_use", "id": "b1", "name": "Bash", "input": {"command": "claude-worker run --name voc-R1"}}]}}).to_string()
                + "\n"
                + &json!({"type": "user", "timestamp": iso(now - 598_000), "message": {"content": [{"type": "tool_result", "tool_use_id": "b1", "content": "cw-20261103-1337-37b8"}]}}).to_string()
                + "\n"),
        );
        let probe = FakeProbe::default()
            .with(41644, crate::probe::Proc::Alive { created_ms: now - 600_000 })
            .with(39072, crate::probe::Proc::Alive { created_ms: now - 600_000 })
            .with(29784, crate::probe::Proc::Alive { created_ms: now - 900_000 });
        let mut e = engine(&d);
        let s = e.tick(now, &probe).unwrap();
        let w = s.leads.iter().find(|l| l.id == "w-1").expect("worker session listed");
        assert_eq!((w.title.as_str(), w.account.as_deref(), w.state), ("voc-R1", Some("worker2"), LeadState::Working));
        let job = s.dispatches.iter().find(|x| x.id == "cw-20261103-1337-37b8").expect("job on the map");
        assert_eq!((job.state, job.from_lead.as_deref(), job.lane.clone()), (DispatchState::Running, Some("m-1"), Lane::ClaudeWorker));
        assert_eq!(s.meters.iter().find(|m| m.dest_key == "cw:worker2").unwrap().label, "5시간 16%");
        assert_eq!(s.worker_accounts.len(), 1);
        // The main Claude account is untouched by the worker's numbers.
        assert!(s.accounts.iter().find(|a| a.vendor == Vendor::Claude).unwrap().windows.is_empty());
        // The shared copy carries the worker account too, apart from the main login (2026-11-11).
        let JsonRead::Ok(v) = files::read_json(&d.path().join(".ai-harness/state/relay/usage.json")) else { panic!("shared copy missing") };
        let cw = &v["claude_worker"]["worker2"];
        assert_eq!(cw["windows"][0]["label"], "5시간");
        assert_eq!(cw["windows"][0]["used"], 16.0);
        assert_eq!(cw["windows"][0]["resets_at"], (now + 3_600_000) / 1000 * 1000);
        assert_eq!(cw["windows"][0]["reached"], false);
        assert!(cw["observed_at"].as_i64().is_some());
        assert!(v["vendors"]["claude"]["windows"].as_array().is_none_or(|w| w.is_empty()));
    }

    /// User 2026-11-27 「설정에서 워커 목록 지웠는데 반영이 안 됨」: removing an account from
    /// claude-worker's config is itself a change the window must get at once, not at the next
    /// heartbeat; and an unchanged worker list must not make every round a new state.
    #[test]
    fn a_removed_worker_account_is_sent_at_once_and_quiet_rounds_stay_quiet() {
        let d = TempDir::new("eng-cw-remove");
        let now = crate::time::now_ms();
        let root = ".ai-harness/state/claude-worker";
        let acc = |n: &str| d.path().join(format!("{root}/accounts/{n}")).to_string_lossy().to_string();
        d.write(&format!("{root}/config.json"), &json!({"accounts": {"worker2": {"config_dir": acc("worker2")}, "ultra": {"config_dir": acc("ultra")}}}).to_string());
        d.write(&format!("{root}/accounts/ultra.limits.json"), &json!({"last": {"unifiedWindows": {"five_hour": {"resetsAt": (now + 3_600_000) / 1000, "utilization": 0.4}}}}).to_string());
        let probe = FakeProbe::default();
        let mut e = engine(&d);
        let s = e.tick(now, &probe).expect("first round is always sent");
        let names = |s: &RelayState| s.worker_accounts.iter().map(|a| a.account_key.clone()).collect::<Vec<_>>();
        assert_eq!(names(&s), vec!["ultra", "worker2"]);
        // Nothing changed: the next worker read (3 s later) sends nothing until the heartbeat.
        assert!(e.tick(now + SLOW_EVERY_MS, &probe).is_none());
        // The settings window removes 「ultra」 (same as `worker_admin::remove_account` leaves it).
        d.write(&format!("{root}/config.json"), &json!({"accounts": {"worker2": {"config_dir": acc("worker2")}}}).to_string());
        let t = now + 2 * SLOW_EVERY_MS;
        assert!(t - now < HEARTBEAT_MS, "the change must not ride on the heartbeat");
        let s = e.tick(t, &probe).expect("the shorter worker list is sent in the same round");
        assert_eq!(names(&s), vec!["worker2"]);
        assert!(e.tick(t + SLOW_EVERY_MS, &probe).is_none());
    }

    /// `~/.claude.json` as Claude Code left it on 2026-11-06: old shape, no per-model week.
    fn claude_cfg_with_cache(d: &TempDir, uuid: &str, fetched_at: i64, resets: i64) {
        let iso = crate::time::tests_support::iso;
        d.write(
            ".claude.json",
            &json!({"oauthAccount": {"accountUuid": uuid, "displayName": "A", "organizationRateLimitTier": "default_claude_max_20x"},
                "cachedUsageUtilization": {"fetchedAtMs": fetched_at, "accountUuid": uuid, "utilization": {
                    "five_hour": {"utilization": 0, "resets_at": null},
                    "seven_day": {"utilization": 0, "resets_at": iso(resets)}}}})
            .to_string(),
        );
    }

    const NOTE: &str = ".ai-harness/state/relay/claude-model-usage.json";

    fn claude_note(d: &TempDir, observed_at: i64, resets: i64) {
        let iso = crate::time::tests_support::iso;
        d.write(
            NOTE,
            &json!({"schema": 1, "plan": "Ultra", "observed_at": observed_at, "source": "claude-code-desktop get_usage", "windows": [
                {"label": "주간", "used_percent": 87, "resets_at": iso(resets)},
                {"label": "주간 · Fable", "used_percent": 100, "resets_at": iso(resets)}]})
            .to_string(),
        );
    }

    fn claude_rows(s: &RelayState) -> Vec<(String, f32, bool)> {
        s.accounts[0].windows.iter().map(|w| (w.label.clone(), w.used_percent, w.reached)).collect()
    }

    /// What the Claude column shows from `~/.claude.json` alone.
    const CACHE_ONLY: [(&str, f32, bool); 2] = [("5시간", 0.0, false), ("주간", 0.0, false)];

    fn rows(r: &[(&str, f32, bool)]) -> Vec<(String, f32, bool)> {
        r.iter().map(|(l, p, x)| (l.to_string(), *p, *x)).collect()
    }

    #[test]
    fn claude_note_missing_changes_nothing() {
        let d = TempDir::new("eng-note-missing");
        let t0 = 1_800_000_000_000;
        claude_cfg_with_cache(&d, "uuid-a", t0 - 60_000, t0 + 5 * 86_400_000);
        let mut e = engine(&d);
        let s = e.tick(t0, &FakeProbe::default()).expect("first state");
        assert_eq!(claude_rows(&s), rows(&CACHE_ONLY));
        assert_eq!((s.accounts[0].observed_at, s.accounts[0].note.as_deref()), (t0 - 60_000, None));
    }

    #[test]
    fn claude_note_older_than_the_cache_is_ignored() {
        let d = TempDir::new("eng-note-old");
        let t0 = 1_800_000_000_000;
        claude_cfg_with_cache(&d, "uuid-a", t0 - 60_000, t0 + 5 * 86_400_000);
        claude_note(&d, t0 - 120_000, t0 + 5 * 86_400_000);
        let mut e = engine(&d);
        let s = e.tick(t0, &FakeProbe::default()).expect("first state");
        assert_eq!(claude_rows(&s), rows(&CACHE_ONLY));
        assert_eq!(s.accounts[0].observed_at, t0 - 60_000);
        // A probe answer newer than the note: the note stays out.
        let key = short_hash("uuid-a");
        assert!(e.book.offer(Vendor::Claude, Some(&key), vec![win("5시간", 7.0)], t0 + 1_000));
        let s = e.tick(t0 + SLOW_EVERY_MS + 1, &FakeProbe::default()).expect("probe numbers");
        assert_eq!(claude_rows(&s), rows(&[("5시간", 7.0, false)]));
    }

    #[test]
    fn claude_note_newer_than_the_cache_is_shown_then_marked_old_and_cleared_on_switch() {
        let d = TempDir::new("eng-note-new");
        let t0 = 1_800_000_000_000;
        let resets = t0 + 5 * 86_400_000;
        claude_cfg_with_cache(&d, "uuid-a", t0 - 6 * 86_400_000, resets);
        claude_note(&d, t0 - 60_000, resets);
        let mut e = engine(&d);
        let s = e.tick(t0, &FakeProbe::default()).expect("first state");
        assert_eq!(claude_rows(&s), rows(&[("주간", 87.0, false), ("주간 · Fable", 100.0, true)]));
        let c = &s.accounts[0];
        assert_eq!((c.observed_at, c.source, c.note.as_deref()), (t0 - 60_000, UsageSource::Live, None));
        // Taken once: an unchanged file does not mark the book dirty again.
        e.book.dirty = false;
        e.tick(t0 + SLOW_EVERY_MS + 1, &FakeProbe::default());
        assert!(!e.book.dirty, "same note offered again");
        // Over two hours old: shown as an old value, like the other 「지난 값」 notes.
        let s = e.tick(t0 + NOTE_STALE_MS, &FakeProbe::default()).expect("note changed");
        assert_eq!(claude_rows(&s).len(), 2);
        assert!(s.accounts[0].note.as_deref().is_some_and(|n| n.ends_with("지난 값")), "got {:?}", s.accounts[0].note);
        // The login changes: the note has no account, so its numbers go with the old ones and stay gone.
        let t1 = t0 + NOTE_STALE_MS + 10_000;
        claude_cfg(&d, "uuid-b-longer", "B");
        let s = e.tick(t1, &FakeProbe::default()).expect("account changed");
        assert!(s.accounts[0].windows.is_empty(), "old note numbers must not stay after a switch");
        assert_eq!(s.accounts[0].source, UsageSource::Checking);
        let s = e.tick(t1 + SLOW_EVERY_MS + 1, &FakeProbe::default());
        assert!(s.is_none_or(|s| s.accounts[0].windows.is_empty()), "note from before the switch came back");
        // A note written after the switch is the new account's (a longer body, so the file's size
        // changes even if the clock has not moved since the last write).
        let iso = crate::time::tests_support::iso;
        d.write(NOTE, &json!({"schema": 1, "observed_at": t1 + 20_000, "source": "after the switch", "windows": [{"label": "주간 · Fable", "used_percent": 100, "resets_at": iso(resets)}, {"label": "주간", "used_percent": 87, "resets_at": iso(resets)}]}).to_string());
        let s = e.tick(t1 + 30_000, &FakeProbe::default()).expect("new note");
        assert_eq!(claude_rows(&s), rows(&[("주간", 87.0, false), ("주간 · Fable", 100.0, true)]));
    }

    #[test]
    fn claude_note_broken_or_other_schema_changes_nothing() {
        let t0 = 1_800_000_000_000;
        for (tag, body) in [("eng-note-bad", "{\"schema\": 1, \"observed_at\": 17999".to_string()), ("eng-note-schema", json!({"schema": 2, "observed_at": t0, "windows": [{"label": "주간", "used_percent": 87}]}).to_string())] {
            let d = TempDir::new(tag);
            claude_cfg_with_cache(&d, "uuid-a", t0 - 60_000, t0 + 5 * 86_400_000);
            d.write(NOTE, &body);
            let mut e = engine(&d);
            let s = e.tick(t0, &FakeProbe::default()).expect("first state");
            assert_eq!(claude_rows(&s), rows(&CACHE_ONLY), "{tag}");
            assert_eq!((s.accounts[0].observed_at, s.accounts[0].note.as_deref(), s.problems.len()), (t0 - 60_000, None, 0), "{tag}");
        }
    }

    #[test]
    fn probe_sessions_are_left_off_the_screen() {
        let d = TempDir::new("eng-probe");
        let e = engine(&d);
        let probe_cwd = e.paths.probe_dir().to_string_lossy().into_owned();
        assert_eq!(norm_path(&probe_cwd), e.probe_dir_norm);
    }

    #[test]
    fn agy_limit_watch_fallback_updates_google_windows_and_respects_account_key() {
        let d = TempDir::new("eng-agy-fallback");
        let now = 1_800_000_000_000i64;
        // Seed active Antigravity login log as `alice@gmail.com`.
        let key = format!("agy:{}", short_hash("alice@gmail.com"));
        d.write(".gemini/antigravity-cli/log/cli-20261203_210000.log", "authenticated successfully as alice@gmail.com\n");
        let mut e = engine(&d);
        e.tick(now, &FakeProbe::default());
        assert_eq!(e.book.account_key(Vendor::Google).as_deref(), Some(key.as_str()));

        // Mismatched accountKey in usage-fallback.json must be rejected.
        d.write(
            ".ai-harness/state/agy-limit-watch/usage-fallback.json",
            &json!({
                "source": "agy-cli",
                "accountKey": "agy-000000000000",
                "observedAt": now + 1_000,
                "hasWeekly": true,
                "used": 99.0,
                "resetsAtMs": now + 7 * 86_400_000,
                "reached": false,
                "fiveHour": {"hasBucket": true, "used": 25.0, "resetsAtMs": now + 5 * 3_600_000, "reached": false}
            })
            .to_string(),
        );
        e.tick(now + SLOW_EVERY_MS + 1_000, &FakeProbe::default());
        assert!(e.book.windows(Vendor::Google).is_empty(), "mismatched accountKey must not overwrite Google usage");

        // Matching accountKey (`agy-<hash>`) is accepted immediately and updates both 5h and weekly windows
        // (extra field guarantees a distinct file size even if NTFS mtime stays within the same ms tick).
        d.write(
            ".ai-harness/state/agy-limit-watch/usage-fallback.json",
            &json!({
                "source": "agy-cli",
                "accountKey": key.replacen("agy:", "agy-", 1),
                "observedAt": now + 5_000,
                "hasWeekly": true,
                "used": 98.2,
                "resetsAtMs": now + 7 * 86_400_000,
                "reached": false,
                "fiveHour": {"hasBucket": true, "used": 11.4, "resetsAtMs": now + 5 * 3_600_000, "reached": false},
                "note": "updated"
            })
            .to_string(),
        );
        let s = e.tick(now + 2 * SLOW_EVERY_MS + 2_000, &FakeProbe::default()).expect("fallback applied");
        let g = s.accounts.iter().find(|a| a.vendor == Vendor::Google).unwrap();
        assert_eq!(g.windows.len(), 2);
        assert_eq!(g.windows[0].label, "5시간");
        assert!((g.windows[0].used_percent - 11.4).abs() < 0.01);
        assert_eq!(g.windows[1].label, "주간");
        assert!((g.windows[1].used_percent - 98.2).abs() < 0.01);
    }

    #[test]
    fn link_agy_refs_attaches_unique_op_and_out_path_and_skips_ambiguous() {
        let mut dispatches = vec![
            Dispatch {
                id: "op-20261203T212209+0900-c41ded1e".into(),
                from_lead: None,
                origin_cwd: Some(r"C:\dev\axq".into()),
                lane: Lane::CodexWorker,
                dest: Destination { key: "codex:gpt-6.2-astra".into(), label: "Codex".into(), lane: Lane::CodexWorker, vendor: Some(Vendor::Openai), provider: None },
                model: None, effort: None, task: None, state: DispatchState::Queued,
                started_at: 1000, ended_at: None, reason: None, rerouted_from: None, tokens: None, from_hint: None,
            },
            Dispatch {
                id: "cos-remote/20261203T212233-2a0a2dfb".into(),
                from_lead: None,
                origin_cwd: Some(r"C:\dev\axq".into()),
                lane: Lane::CosWebGpt,
                dest: Destination { key: "cos:oldlap:gpt-6-pro".into(), label: "GPT-6 Pro · oldlap".into(), lane: Lane::CosWebGpt, vendor: Some(Vendor::Openai), provider: Some("oldlap".into()) },
                model: None, effort: None, task: None, state: DispatchState::Running,
                started_at: 1000, ended_at: None, reason: None, rerouted_from: None, tokens: None, from_hint: None,
            },
            Dispatch {
                id: "pro-review/20261203T212000-abcdef".into(),
                from_lead: None,
                origin_cwd: None,
                lane: Lane::CosWebGpt,
                dest: Destination { key: "cos:gpt-6-2-thinking".into(), label: "GPT-6.2 Sol · 웹".into(), lane: Lane::CosWebGpt, vendor: Some(Vendor::Openai), provider: None },
                model: None, effort: None, task: None, state: DispatchState::Running,
                started_at: 1000, ended_at: None, reason: None, rerouted_from: None, tokens: None, from_hint: None,
            },
        ];
        let mut out_paths = HashMap::new();
        out_paths.insert("cos-remote/20261203T212233-2a0a2dfb".into(), "c:\\dev\\axq\\mission17.md".into());
        let refs = vec![
            AgyWorkerRef { session_id: "agy-1".into(), key: AgyRefKey::OpId("op-20261203T212209+0900-c41ded1e".into()), at_ms: 1000 },
            AgyWorkerRef { session_id: "agy-1".into(), key: AgyRefKey::OutPath("c:\\dev\\axq\\mission17.md".into()), at_ms: 1000 },
            // Two sessions mention the same runId: must stay unlinked rather than guessing.
            AgyWorkerRef { session_id: "agy-1".into(), key: AgyRefKey::RunId("20261203T212000-abcdef".into()), at_ms: 1000 },
            AgyWorkerRef { session_id: "agy-2".into(), key: AgyRefKey::RunId("20261203T212000-abcdef".into()), at_ms: 1000 },
        ];
        let amb = link_agy_refs(&mut dispatches, &refs, &out_paths);
        assert_eq!(dispatches[0].from_lead.as_deref(), Some("agy-1"));
        assert_eq!(dispatches[1].from_lead.as_deref(), Some("agy-1"));
        assert_eq!(dispatches[2].from_lead, None);
        assert!(amb.contains("pro-review/20261203T212000-abcdef"));

        // COS P2 #9: ambiguous strong RunId must NOT fall through to OutPath or cwd linking.
        let mut d_amb = dispatch(None, r"C:\dev\only-one");
        d_amb.id = "cos-remote/20261203T212000-abcdef".into();
        d_amb.started_at = 1000;
        let mut op_amb = HashMap::new();
        op_amb.insert(d_amb.id.clone(), "c:\\dev\\only-one\\out.md".into());
        let mut refs_amb = refs.clone();
        refs_amb.push(AgyWorkerRef { session_id: "agy-1".into(), key: AgyRefKey::OutPath("c:\\dev\\only-one\\out.md".into()), at_ms: 1000 });
        let mut list = vec![d_amb];
        let amb2 = link_agy_refs(&mut list, &refs_amb, &op_amb);
        assert_eq!(list[0].from_lead, None, "ambiguous RunId must block OutPath fallback");
        link_leads_inner(&mut list, &[lead("agy-1", r"C:\dev\only-one")], &amb2, &mut |_| None);
        assert_eq!(list[0].from_lead, None, "ambiguous RunId must block cwd fallback");
    }

    #[test]
    fn cos_review_google_account_clock_back_web_isolation_and_subagent_meters() {
        // COS P1 #5: fallback with missing accountKey is rejected; fallback on placeholder GOOGLE_KEY
        // rekeys to account A so a later login on account B cleanly clears account A's numbers.
        let d = TempDir::new("eng-cos-acct");
        let t0 = 1_800_000_000_000i64;
        let mut e = engine(&d);
        e.tick(t0, &FakeProbe::default());
        assert_eq!(e.book.account_key(Vendor::Google).as_deref(), Some(GOOGLE_KEY));

        d.write(
            ".ai-harness/state/agy-limit-watch/usage-fallback.json",
            &json!({"source": "agy-cli", "observedAt": t0 + 1_000, "hasWeekly": true, "used": 80.0}).to_string(),
        );
        e.tick(t0 + SLOW_EVERY_MS + 1_000, &FakeProbe::default());
        assert!(e.book.windows(Vendor::Google).is_empty(), "missing accountKey must be rejected");

        let key_a = format!("agy:{}", short_hash("acct-a@example.com"));
        d.write(
            ".ai-harness/state/agy-limit-watch/usage-fallback.json",
            &json!({
                "source": "agy-cli",
                "accountKey": key_a.replacen("agy:", "agy-", 1),
                "observedAt": t0 + 2_000,
                "hasWeekly": true,
                "used": 77.0,
                "fiveHour": {"hasBucket": true, "used": 15.0}
            })
            .to_string(),
        );
        e.tick(t0 + 2 * SLOW_EVERY_MS + 2_000, &FakeProbe::default());
        assert_eq!(e.book.account_key(Vendor::Google).as_deref(), Some(key_a.as_str()));
        assert!(!e.book.windows(Vendor::Google).is_empty());

        // Later login log reveals account B: account A's numbers must wipe cleanly.
        agy_log(&d, "cli-20261203_220000.log", "authenticated successfully as acct-b@example.com\n");
        let t_sw = t0 + 3 * SLOW_EVERY_MS + 3_000;
        e.tick(t_sw, &FakeProbe::default());
        assert!(e.book.windows(Vendor::Google).is_empty(), "switching from fallback-rekeyed A to B must clear usage");
        assert_eq!(e.google_gen, 2);

        // COS P1 #6: clock set back after account switch must clamp `google_switch_at` so fresh
        // new-gen probes and fallbacks are accepted, while stale-gen probes still drop.
        let t_back = t_sw - 3_600_000;
        e.tick(t_back, &FakeProbe::default());
        assert!(e.google_switch_at <= t_back);
        e.apply_probe(ProbeResult::Agy { gen: 1, started_ms: t_back + 1_000, finished_ms: t_back + 2_000, output: Ok(agy_answer(0.0)) }, t_back + 2_000);
        assert!(e.agy.is_none(), "old generation probe must still be dropped after clock-back");
        e.apply_probe(ProbeResult::Agy { gen: 2, started_ms: t_back + 1_000, finished_ms: t_back + 2_000, output: Ok(agy_answer(0.8)) }, t_back + 2_000);
        assert!(e.agy.is_some(), "new generation probe must be accepted after clock-back");

        // COS P2 #12 & #14: newer web Gemini timestamp must NOT block Antigravity fallback, and an
        // older delayed full probe must NOT overwrite fresher fallback 5h/weekly while still merging secondary windows.
        let d2 = TempDir::new("eng-cos-web-fb");
        let now = 1_800_000_000_000i64;
        let key_c = format!("agy:{}", short_hash("c@example.com"));
        agy_log(&d2, "cli-20261203_220000.log", "authenticated successfully as c@example.com\n");
        d2.write(".ai-harness/state/gemini-web/usage.json", &json!({"observedMs": now + 10_000, "fiveHour": {"used": 30, "resetsAt": now + 3_600_000}}).to_string());
        let mut e2 = engine(&d2);
        e2.tick(now + 11_000, &FakeProbe::default());
        assert!(e2.book.windows(Vendor::Google).iter().any(|w| w.label == "웹 5시간"));

        // Fallback observed at `now + 5_000` (older than web's `now + 10_000`, but newer than agy's 0).
        d2.write(
            ".ai-harness/state/agy-limit-watch/usage-fallback.json",
            &json!({
                "source": "agy-cli",
                "accountKey": key_c.replacen("agy:", "agy-", 1),
                "observedAt": now + 5_000,
                "hasWeekly": true,
                "used": 42.0,
                "fiveHour": {"hasBucket": true, "used": 9.0}
            })
            .to_string(),
        );
        let s2 = e2.tick(now + 15_000, &FakeProbe::default()).expect("agy fallback accepted despite newer web");
        let g2 = s2.accounts.iter().find(|a| a.vendor == Vendor::Google).unwrap();
        assert!(g2.windows.iter().any(|w| w.label == "주간" && (w.used_percent - 42.0).abs() < 0.01));
        assert!(g2.windows.iter().any(|w| w.label == "웹 5시간"));

        // Older full probe (`now + 3_000`) arrives late: keeps 5h=9% and weekly=42%, merges secondary `주간 · Claude·GPT`.
        let full_json = json!({
            "status": "SUCCESS",
            "command": {"data": {"groups": [
                {"name": "Gemini", "buckets": [{"window": "5h", "remaining_fraction": 0.5, "reset_time": "2027-01-15T10:00:00Z"}, {"window": "weekly", "remaining_fraction": 0.1, "reset_time": "2027-01-20T10:00:00Z"}]},
                {"name": "Claude/GPT", "buckets": [{"window": "weekly", "remaining_fraction": 0.2, "reset_time": "2027-01-20T10:00:00Z"}]}
            ]}}
        })
        .to_string();
        let gen = e2.google_gen;
        e2.apply_probe(ProbeResult::Agy { gen, started_ms: now + 1_000, finished_ms: now + 3_000, output: Ok(full_json) }, now + 16_000);
        let (_, agy_ws) = e2.agy.as_ref().unwrap();
        assert!((agy_ws.iter().find(|w| w.label == "5시간").unwrap().used_percent - 9.0).abs() < 0.01);
        assert!((agy_ws.iter().find(|w| w.label == "주간").unwrap().used_percent - 42.0).abs() < 0.01);
        let cg = agy_ws.iter().find(|w| w.label == "주간 · Claude·GPT").expect("secondary bucket merged");
        assert!((cg.used_percent - 80.0).abs() < 0.01);
        assert_eq!(cg.observed_at, Some(now + 3_000));

        // COS P2 #17: Claude·GPT swarm uses Claude·GPT bucket, Gemini swarm uses Gemini bucket, unknown shows 확인 중.
        let acc = AccountUsage {
            vendor: Vendor::Google,
            account_key: key_c,
            account_label: "Gemini".into(),
            windows: vec![win("5시간", 10.0), win("주간", 20.0), win("주간 · Claude·GPT", 95.0)],
            source: UsageSource::Live,
            observed_at: now,
            switched_at: None,
            note: None,
        };
        let gem_sub = Destination { key: "sub:agy-swarm".into(), label: "스웜".into(), lane: Lane::Subagent, vendor: Some(Vendor::Google), provider: None };
        let cg_sub = Destination { key: "sub:agy-swarm:claude-gpt".into(), label: "스웜 · Claude·GPT".into(), lane: Lane::Subagent, vendor: Some(Vendor::Google), provider: None };
        let unk_sub = Destination { key: "sub:agy-swarm:unknown".into(), label: "스웜".into(), lane: Lane::Subagent, vendor: Some(Vendor::Google), provider: None };
        assert_eq!(Engine::meter(&gem_sub, std::slice::from_ref(&acc), &[], None).label, "주간 20%");
        assert_eq!(Engine::meter(&cg_sub, std::slice::from_ref(&acc), &[], None).label, "주간 · Claude·GPT 95%");
        assert_eq!(Engine::meter(&unk_sub, std::slice::from_ref(&acc), &[], None).label, "확인 중");
    }
}
