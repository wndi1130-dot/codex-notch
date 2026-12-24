//! claude-worker: Claude Code sessions on a second account, run by a supervisor per job.
//!
//! Everything lives under `~/.ai-harness/state/claude-worker` and is only read here:
//! - `config.json` names the accounts and their `CLAUDE_CONFIG_DIR` (`accounts.<name>.config_dir`).
//!   The sessions of an account are in that folder's `sessions\` and `projects\`, not `~/.claude`.
//! - `jobs\<id>\job.json` is the request (never changes): name, session id, account, model, folder.
//! - `jobs\<id>\status.json` is the supervisor's snapshot: `Starting` / `Active` / `Parked` / `Closed`,
//!   the supervisor's pid + creation time, and a heartbeat every 30 seconds.
//! - `jobs\<id>\turns\<n>\result.json` holds a finished turn's error code (`F-…`) or null.
//! - `accounts\<name>.limits.json` is the account's last `rate_limit_event` (5-hour and weekly use),
//!   written only when a turn ends. While a turn runs, its `turns\<n>\stream.jsonl` gets every
//!   `rate_limit_event` as it happens, so running jobs' streams are followed and merged in.
//!
//! The job record does not say which session started it, so the sender is found elsewhere (the
//! engine matches job ids printed into a session's transcript).

use crate::files::{self, JsonRead, JsonlTail, Stamp};
use crate::probe::{same_process, Liveness, ProcessProbe};
use crate::state::*;
use crate::text::{basename, pretty_model};
use crate::time::filetime_to_ms;
use crate::usage::LIVE_FOR_MS;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// The supervisor writes a heartbeat every 30 seconds; four missed ones mean it is gone.
pub const HEARTBEAT_STALE_MS: i64 = 120_000;
/// claude-worker gives up on a supervisor that has not started in 2 minutes
/// (`F-SUPERVISOR-NEVER-STARTED`); a little slack for the record to land.
pub const STARTING_LOST_MS: i64 = 150_000;
/// Creation times of the same process read twice can differ by rounding.
const PROC_TOLERANCE_MS: i64 = 3_000;
/// A stamp this far ahead of the clock was written before the clock went back: no proof of life.
const FUTURE_SLACK_MS: i64 = 5_000;

#[derive(Debug, Clone, PartialEq)]
pub struct CwAccount {
    pub name: String,
    pub config_dir: PathBuf,
}

/// Accounts from `config.json`, sorted by name. Empty when the file is missing or damaged.
pub fn parse_accounts(cfg: &Value) -> Vec<CwAccount> {
    let mut out: Vec<CwAccount> = cfg["accounts"]
        .as_object()
        .map(|m| {
            m.iter()
                .filter_map(|(name, a)| a["config_dir"].as_str().filter(|d| !d.trim().is_empty()).map(|d| CwAccount { name: name.clone(), config_dir: PathBuf::from(d) }))
                .collect()
        })
        .unwrap_or_default();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

#[derive(Debug, Clone, PartialEq)]
pub struct JobInfo {
    pub id: String,
    pub name: Option<String>,
    pub session_id: Option<String>,
    pub account: String,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub created_ms: i64,
}

pub fn parse_job(v: &Value, dir_name: &str) -> Option<JobInfo> {
    let created_ms = v["created_at"].as_i64()? * 1000;
    let text = |k: &str| v[k].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    Some(JobInfo {
        id: text("id").unwrap_or_else(|| dir_name.to_string()),
        name: text("name"),
        session_id: text("session_id"),
        account: text("account").unwrap_or_else(|| "worker".into()),
        // `\\?\C:\…` is how Rust spelled the canonical path; the window wants the plain one.
        cwd: text("cwd").map(|c| c.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(c)),
        model: text("model"),
        effort: text("effort"),
        created_ms,
    })
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct JobStatus {
    pub state: String,
    /// (pid, creation time in ms) of the supervisor, when it is recorded.
    pub supervisor: Option<(u32, i64)>,
    pub heartbeat_ms: Option<i64>,
    pub started_ms: Option<i64>,
    pub error: Option<String>,
}

pub fn parse_status(v: &Value) -> JobStatus {
    let identity = |x: &Value| Some((x["pid"].as_u64()? as u32, filetime_to_ms(x["created"].as_u64()?)));
    JobStatus {
        state: v["state"].as_str().unwrap_or("").to_string(),
        supervisor: identity(&v["supervisor"]),
        heartbeat_ms: v["heartbeat"].as_i64().map(|s| s * 1000),
        started_ms: v["started_at"].as_i64().map(|s| s * 1000),
        error: v["error"].as_str().map(str::to_string),
    }
}

fn model_label(m: &str) -> String {
    if m.to_lowercase().starts_with("claude-") {
        return pretty_model(m);
    }
    let mut c = m.chars();
    c.next().map(|f| f.to_uppercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

fn error_words(code: &str) -> String {
    let what = match code {
        "F-LIMIT" | "F-LIMIT-SUSPECTED" => "워커 계정 한도에 걸림",
        "F-AUTH" => "워커 계정 로그인 필요",
        "F-WALL" => "시간 한도를 넘겨 멈춤",
        "F-IDLE" => "오래 소식이 없어 멈춤",
        "F-MAX-TURNS" => "턴 한도에 닿음",
        "F-LOOP" => "같은 일을 되풀이해 멈춤",
        "F-MEM" => "메모리 한도를 넘김",
        "F-SUPERVISOR-DIED" | "F-SUPERVISOR-STALLED" | "F-SUPERVISOR-NEVER-STARTED" => "감독자가 멈춤",
        _ => "오류로 끝남",
    };
    format!("{what} ({code})")
}

/// A supervisor process that is still alive but hasn't updated heartbeat this long is stalled (VSM #19).
const ALIVE_HEARTBEAT_STALLED_MS: i64 = 5 * 60_000;
/// Wait this long after `status.json` becomes Parked/Closed before caching as settled if no
/// `result.json` error was seen yet, so a delayed `result.json` is not missed (VSM #18).
const SETTLE_RESULT_GRACE_MS: i64 = 10_000;

/// What a job is doing now. `supervisor` is the liveness of the recorded supervisor (Unknown when
/// none is recorded); `turn_error` is the newest finished turn's code (outer None when unread).
pub fn judge(st: &JobStatus, supervisor: Liveness, turn_error: Option<Option<String>>, status_mtime: i64, now: i64) -> (DispatchState, Option<i64>, Option<String>) {
    let fresh = |at: Option<i64>, limit: i64| at.is_some_and(|t| t <= now + FUTURE_SLACK_MS && now - t <= limit);
    let ended_at = st.heartbeat_ms.unwrap_or(status_mtime);
    match st.state.as_str() {
        "Active" => match supervisor {
            Liveness::Alive => {
                if let Some(hb) = st.heartbeat_ms {
                    if hb <= now + FUTURE_SLACK_MS && now - hb > ALIVE_HEARTBEAT_STALLED_MS {
                        return (DispatchState::Lost, Some(ended_at), Some("감독자 심장박동이 5분 넘게 멈춤".into()));
                    }
                }
                (DispatchState::Running, None, None)
            }
            Liveness::Dead => (DispatchState::Lost, Some(ended_at), Some("감독자가 끝 기록 없이 사라짐".into())),
            Liveness::Unknown if fresh(st.heartbeat_ms, HEARTBEAT_STALE_MS) => (DispatchState::Running, None, None),
            Liveness::Unknown => (DispatchState::Lost, Some(ended_at), Some("감독 기록이 2분 넘게 멈춤".into())),
        },
        // Waiting for its supervisor (first start, or woken by `send`).
        "Starting" => {
            if supervisor == Liveness::Alive || fresh(st.started_ms.or(st.heartbeat_ms).or(Some(status_mtime)), STARTING_LOST_MS) {
                (DispatchState::Running, None, Some("시작 준비 중".into()))
            } else {
                (DispatchState::Lost, Some(ended_at), Some("감독자가 시작되지 않음".into()))
            }
        }
        "Parked" | "Closed" => {
            let code = st.error.clone().or(turn_error.flatten());
            match code.as_deref() {
                None => (DispatchState::Done, Some(ended_at), None),
                Some(c @ ("F-LIMIT" | "F-LIMIT-SUSPECTED")) => (DispatchState::QuotaStopped, Some(ended_at), Some(error_words(c))),
                Some(c) => (DispatchState::Failed, Some(ended_at), Some(error_words(c))),
            }
        }
        other => (DispatchState::Lost, Some(ended_at), Some(format!("상태를 알 수 없음 ({})", if other.is_empty() { "비어 있음" } else { other }))),
    }
}

pub fn dest_for(account: &str) -> Destination {
    Destination { key: format!("cw:{account}"), label: format!("클로드 워커 · {account}"), lane: Lane::ClaudeWorker, vendor: Some(Vendor::Claude), provider: Some(account.to_string()) }
}

pub fn to_dispatch(job: &JobInfo, verdict: (DispatchState, Option<i64>, Option<String>)) -> Dispatch {
    let (state, ended_at, reason) = verdict;
    Dispatch {
        id: job.id.clone(),
        from_lead: None,
        // The job's folder is where the worker works, not where the sender sits: matching it to
        // a session by folder would be a guess.
        origin_cwd: None,
        lane: Lane::ClaudeWorker,
        dest: dest_for(&job.account),
        model: job.model.as_deref().map(model_label),
        effort: job.effort.clone(),
        task: Some(job.name.clone().unwrap_or_else(|| job.id.clone())),
        state,
        started_at: job.created_ms,
        ended_at,
        reason,
        rerouted_from: None,
        tokens: None,
        // claude-worker does not record who sent the job; the engine replaces this when a
        // session's transcript shows the launch.
        from_hint: Some(match job_folder(job.cwd.as_deref()) {
            Some(f) => format!("보낸 세션 기록 없음 · {f} 작업"),
            None => "보낸 세션 기록 없음".into(),
        }),
    }
}

fn window_label(key: &str) -> String {
    match key {
        "five_hour" => "5시간".into(),
        "seven_day" => "주간".into(),
        "seven_day_opus" => "주간 · Opus".into(),
        "seven_day_sonnet" => "주간 · Sonnet".into(),
        k => k.replace('_', " "),
    }
}

fn window_rank(key: &str) -> u8 {
    match key {
        "five_hour" => 0,
        "seven_day" => 1,
        _ => 2,
    }
}

/// One limit window as one `rate_limit_event` saw it.
#[derive(Debug, Clone, PartialEq)]
pub struct WindowReading {
    /// `five_hour`, `seven_day`, `seven_day_opus`, …
    pub key: String,
    /// Fraction used (0.16 = 16%; above 1 once the limit is passed).
    pub used: f64,
    /// Reset in epoch seconds; it names the window instance (the next window resets later).
    pub resets_at: Option<i64>,
    pub rejected: bool,
    /// When this was written (ms): the file's or stream's modification time.
    pub at: i64,
}

/// Windows shown and judged. `seven_day_overage_included` is left out: it never stopped the
/// worker (2026-11-11 file: 54% while 주간 was rejected at 100%), and the main login's `/usage`
/// has no such row either.
fn shown_key(k: &str) -> bool {
    !k.ends_with("_overage_included")
}

/// The windows of one `rate_limit_info` (a stream line, or the account file's `last`).
pub fn event_windows(info: &Value, at: i64) -> Vec<WindowReading> {
    let Some(windows) = info["unifiedWindows"].as_object() else { return Vec::new() };
    windows
        .iter()
        .filter(|(k, _)| shown_key(k))
        .filter_map(|(k, w)| {
            // Each window carries its own status; older events said it only for the event's type.
            let rejected = match w["status"].as_str() {
                Some(s) => s == "rejected",
                None => info["rateLimitType"].as_str() == Some(k.as_str()) && info["status"].as_str() == Some("rejected"),
            };
            Some(WindowReading { key: k.clone(), used: w["utilization"].as_f64()?, resets_at: w["resetsAt"].as_i64(), rejected, at })
        })
        .collect()
}

/// Windows of `<account>.limits.json`: `last` is the newest event, `types.<kind>` the newest event
/// of each kind — possibly from an earlier window, so its rejection counts only for the same
/// window (same reset). Trusting it alone kept last week's 「소진」 on the new week (2026-11-11).
/// `at` is when the file was written: `merge_readings` lets the newest observation of a window
/// win, because use can also drop inside one window (a limit reset pass keeps `resetsAt`).
pub fn parse_limit_readings(v: &Value, at: i64) -> Vec<WindowReading> {
    let last = if v["last"]["unifiedWindows"].is_object() {
        &v["last"]
    } else {
        match v["types"].as_object().and_then(|t| t.values().find(|e| e["unifiedWindows"].is_object())) {
            Some(e) => e,
            None => return Vec::new(),
        }
    };
    let mut out = event_windows(last, at);
    for w in &mut out {
        if w.rejected || !last["unifiedWindows"][w.key.as_str()]["status"].is_null() {
            continue;
        }
        let t = &v["types"][w.key.as_str()];
        let t_reset = t["unifiedWindows"][w.key.as_str()]["resetsAt"].as_i64().or_else(|| t["resetsAt"].as_i64());
        w.rejected = t["status"].as_str() == Some("rejected") && w.resets_at.is_some() && t_reset == w.resets_at;
    }
    out
}

/// Folds readings in, window by window: a later reset is a later window and replaces the older
/// one. Within one window the most recently observed reading (`at`) stands, even when it is lower:
/// a limit reset pass drops use to 0 and clears 「소진」 without moving `resetsAt` (worker2,
/// 2026-11-13: the old 50% beat the new 0% while use was taken as only growing). An older reading
/// arriving later is ignored; two stamped at the same time can't be ordered, so the higher use and
/// any rejection stand.
pub fn merge_readings(into: &mut Vec<WindowReading>, more: &[WindowReading]) {
    for m in more {
        let Some(w) = into.iter_mut().find(|w| w.key == m.key) else {
            into.push(m.clone());
            continue;
        };
        let later = match (m.resets_at, w.resets_at) {
            (Some(a), Some(b)) => a > b,
            (Some(_), None) => true,
            _ => false,
        };
        if later {
            *w = m.clone();
        } else if m.resets_at == w.resets_at {
            if m.at > w.at {
                w.used = m.used;
                w.rejected = m.rejected;
                w.at = m.at;
            } else if m.at == w.at {
                w.used = w.used.max(m.used);
                w.rejected |= m.rejected;
            }
        }
    }
}

/// Readings as the window draws them, 5-hour first, then weekly.
pub fn usage_windows(readings: &[WindowReading]) -> Vec<UsageWindow> {
    let mut r: Vec<&WindowReading> = readings.iter().collect();
    r.sort_by(|a, b| window_rank(&a.key).cmp(&window_rank(&b.key)).then(a.key.cmp(&b.key)));
    r.into_iter()
        .map(|w| UsageWindow {
            label: window_label(&w.key),
            used_percent: (w.used * 100.0).clamp(0.0, 100.0) as f32,
            resets_at: w.resets_at.map(|s| s * 1000),
            reset_text: None,
            reached: w.rejected,
            observed_at: None,
        })
        .collect()
}

/// Windows of `<account>.limits.json`. `utilization` is a fraction (0.16 = 16%), `resetsAt` epoch
/// seconds. A window is used up when an event of that same window said `rejected`.
pub fn parse_limits(v: &Value) -> Vec<UsageWindow> {
    usage_windows(&parse_limit_readings(v, 0))
}

/// The newest `rate_limit_event` among stream lines, as readings.
fn stream_readings(lines: &[Value], at: i64) -> Option<Vec<WindowReading>> {
    lines.iter().rev().find(|l| l["type"] == "rate_limit_event").map(|l| event_windows(l.get("rate_limit_info").unwrap_or(l), at)).filter(|r| !r.is_empty())
}

/// The account's usage as the window shows it. The file changes only when a worker runs, so a
/// window whose reset has passed shows 0 with a note instead of the old percent.
pub fn account_usage(account: &str, windows: Option<&[UsageWindow]>, observed_at: i64, now: i64) -> AccountUsage {
    let label = format!("클로드 워커 · {account}");
    let Some(windows) = windows.filter(|w| !w.is_empty()) else {
        return AccountUsage {
            vendor: Vendor::Claude,
            account_key: account.to_string(),
            account_label: label,
            windows: Vec::new(),
            source: UsageSource::Unavailable,
            observed_at: 0,
            switched_at: None,
            note: Some("워커가 아직 한도 기록을 남기지 않았어요".into()),
        };
    };
    let windows = windows
        .iter()
        .map(|w| match w.resets_at {
            Some(r) if r <= now => UsageWindow { used_percent: 0.0, resets_at: None, reset_text: Some("초기화 지남 · 워커가 쓸 때 갱신".into()), reached: false, ..w.clone() },
            _ => w.clone(),
        })
        .collect();
    AccountUsage {
        vendor: Vendor::Claude,
        account_key: account.to_string(),
        account_label: label,
        windows,
        source: if now - observed_at > LIVE_FOR_MS || observed_at > now + FUTURE_SLACK_MS { UsageSource::Cached } else { UsageSource::Live },
        observed_at,
        switched_at: None,
        note: Some("워커가 쓸 때만 갱신".into()),
    }
}

/// Number of the newest turn folder (`turns\000003` → 3).
fn newest_turn(dir: &Path) -> Option<PathBuf> {
    std::fs::read_dir(dir.join("turns")).ok()?.flatten().filter_map(|e| e.file_name().to_str().and_then(|n| n.parse::<u32>().ok()).map(|n| (n, e.path()))).max_by_key(|(n, _)| *n).map(|(_, p)| p)
}

/// On first sight of a running turn's stream, read only its end: rate events come with every
/// model call, so the newest one is near the end.
const STREAM_FIRST_WINDOW: u64 = 2 * 1024 * 1024;

/// The newest limit reading a job's own turn stream showed.
struct LiveTurn {
    stream: PathBuf,
    /// Followed only while the job runs; a stopped turn's stream no longer grows.
    tail: Option<JsonlTail>,
    readings: Vec<WindowReading>,
}

struct JobCache {
    job_stamp: Option<Stamp>,
    job: Option<JobInfo>,
    status_stamp: Option<Stamp>,
    status: Option<JobStatus>,
    /// Newest finished turn's error code, read when the job is parked or closed.
    turn_error: Option<Option<String>>,
    live: Option<LiveTurn>,
    /// A parked or closed job's dispatch, reused while its folder's time stays the same.
    /// claude-worker replaces `status.json` by rename, which changes the folder's time, so a `send`
    /// that wakes the job is seen at once (2026-11-15: re-checking 350 finished jobs every 3 s
    /// took ~270 ms of Relay's ~10 % CPU).
    settled: Option<(i64, Dispatch)>,
}

impl JobCache {
    /// claude-worker writes the account file only when a turn ends, so while a turn runs its
    /// `stream.jsonl` is the only fresh source (2026-11-11: one 11-minute turn went 11% → 104%).
    fn follow_turn(&mut self, dir: &Path, now: i64) {
        let Some(turn) = newest_turn(dir) else { return };
        let stream = turn.join("stream.jsonl");
        if self.live.as_ref().is_none_or(|l| l.stream != stream) {
            let readings = self.live.take().map(|l| l.readings).unwrap_or_default();
            self.live = Some(LiveTurn { tail: Some(JsonlTail::new(stream.clone(), Some(STREAM_FIRST_WINDOW))), stream, readings });
        }
        let Some(live) = self.live.as_mut() else { return };
        let tail = live.tail.get_or_insert_with(|| JsonlTail::new(live.stream.clone(), Some(STREAM_FIRST_WINDOW)));
        let chunk = tail.poll();
        let at = files::mtime_ms(&live.stream).unwrap_or(now);
        if let Some(r) = stream_readings(&chunk.lines, at) {
            live.readings = r;
        }
    }

    fn stop_following(&mut self) {
        if let Some(l) = self.live.as_mut() {
            l.tail = None;
        }
    }
}

pub struct CwScan {
    pub dispatches: Vec<Dispatch>,
    /// Worker session id → (job id, job name): the session list names a worker by its job.
    pub sessions: HashMap<String, (String, Option<String>)>,
    pub usage: Vec<AccountUsage>,
    pub accounts: Vec<CwAccount>,
}

pub struct ClaudeWorkerScanner {
    root: PathBuf,
    cfg_stamp: Option<Option<Stamp>>,
    accounts: Vec<CwAccount>,
    jobs: HashMap<String, JobCache>,
    /// Per account: (stamp, readings) of the last good read of its limits file.
    limits: HashMap<String, (Option<Stamp>, Vec<WindowReading>)>,
}

impl ClaudeWorkerScanner {
    /// `root` is `~/.ai-harness/state/claude-worker`.
    pub fn new(root: PathBuf) -> Self {
        Self { root, cfg_stamp: None, accounts: Vec::new(), jobs: HashMap::new(), limits: HashMap::new() }
    }

    pub fn scan(&mut self, now: i64, probe: &dyn ProcessProbe) -> CwScan {
        let cfg_path = self.root.join("config.json");
        let stamp = files::stamp(&cfg_path);
        if self.cfg_stamp != Some(stamp) {
            match files::read_json(&cfg_path) {
                JsonRead::Ok(v) => {
                    self.accounts = parse_accounts(&v);
                    self.cfg_stamp = Some(stamp);
                }
                // Half-written: keep the accounts known so far and look again next time.
                JsonRead::Corrupt => {}
                JsonRead::Missing => {
                    self.accounts.clear();
                    self.cfg_stamp = Some(stamp);
                }
            }
        }
        let mut out = CwScan { dispatches: Vec::new(), sessions: HashMap::new(), usage: Vec::new(), accounts: self.accounts.clone() };
        let mut seen = Vec::new();
        if let Ok(rd) = std::fs::read_dir(self.root.join("jobs")) {
            for e in rd.flatten() {
                let dir = e.path();
                let Some(name) = dir.file_name().and_then(|n| n.to_str()).map(str::to_string) else { continue };
                if !name.starts_with("cw-") {
                    continue;
                }
                seen.push(name.clone());
                let c = self.jobs.entry(name.clone()).or_insert(JobCache { job_stamp: None, job: None, status_stamp: None, status: None, turn_error: None, live: None, settled: None });
                // The folder's time comes with the listing (no extra file access on Windows).
                let dir_ms = e.metadata().ok().and_then(|m| m.modified().ok()).map(crate::time::system_time_ms);
                if let (Some((at, d)), Some(job), Some(ms)) = (&c.settled, &c.job, dir_ms) {
                    if *at == ms {
                        if let Some(sid) = &job.session_id {
                            out.sessions.insert(sid.clone(), (job.id.clone(), job.name.clone()));
                        }
                        out.dispatches.push(d.clone());
                        continue;
                    }
                }
                c.settled = None;
                let js = files::stamp(&dir.join("job.json"));
                if c.job.is_none() || c.job_stamp != js {
                    if let JsonRead::Ok(v) = files::read_json(&dir.join("job.json")) {
                        c.job = parse_job(&v, &name);
                        c.job_stamp = js;
                    }
                }
                let Some(job) = c.job.clone() else { continue };
                let ss = files::stamp(&dir.join("status.json"));
                if c.status.is_none() || c.status_stamp != ss {
                    match files::read_json(&dir.join("status.json")) {
                        JsonRead::Ok(v) => {
                            c.status = Some(parse_status(&v));
                            c.status_stamp = ss;
                            c.turn_error = None;
                        }
                        JsonRead::Corrupt => {} // being replaced right now; keep the last snapshot
                        JsonRead::Missing => {
                            c.status = None;
                            c.status_stamp = ss;
                        }
                    }
                }
                let verdict = match &c.status {
                    Some(st) => {
                        let finished = matches!(st.state.as_str(), "Parked" | "Closed");
                        // P2-03: re-check delayed result.json if previous check found none.
                        if finished && c.turn_error.as_ref().is_none_or(|e| e.is_none()) {
                            let found = newest_turn(&dir).and_then(|t| files::read_json(&t.join("result.json")).ok()).and_then(|v| v["error"].as_str().map(str::to_string));
                            if found.is_some() || c.turn_error.is_none() {
                                c.turn_error = Some(found);
                            }
                        }
                        // A parked or closed job is judged by its record alone: no process to ask.
                        let live = match st.supervisor {
                            Some((pid, created)) if !finished => same_process(probe, pid, created, PROC_TOLERANCE_MS),
                            _ => Liveness::Unknown,
                        };
                        judge(st, live, c.turn_error.clone(), ss.map(|s| s.mtime_ms).unwrap_or(job.created_ms), now)
                    }
                    // No snapshot yet: a job only just created is starting, an older one never did.
                    None if now - job.created_ms <= STARTING_LOST_MS && job.created_ms <= now + FUTURE_SLACK_MS => (DispatchState::Running, None, Some("시작 준비 중".into())),
                    None => (DispatchState::Lost, Some(job.created_ms), Some("감독 기록이 없음".into())),
                };
                if let Some(sid) = &job.session_id {
                    out.sessions.insert(sid.clone(), (job.id.clone(), job.name.clone()));
                }
                if verdict.0 == DispatchState::Running {
                    c.follow_turn(&dir, now);
                } else {
                    c.stop_following();
                }
                let finished = c.status.as_ref().is_some_and(|st| matches!(st.state.as_str(), "Parked" | "Closed"));
                let has_result_or_aged = c.turn_error.as_ref().is_some_and(|e| e.is_some())
                    || ss.is_some_and(|s| now - s.mtime_ms >= SETTLE_RESULT_GRACE_MS);
                let d = to_dispatch(&job, verdict);
                if let (true, true, Some(ms)) = (finished, has_result_or_aged, dir_ms) {
                    c.settled = Some((ms, d.clone()));
                }
                out.dispatches.push(d);
            }
        }
        self.jobs.retain(|k, _| seen.contains(k));
        // An account taken out of the config leaves no reading behind (2026-11-27).
        self.limits.retain(|name, _| self.accounts.iter().any(|a| a.name == *name));

        for a in &self.accounts {
            let path = self.root.join("accounts").join(format!("{}.limits.json", a.name));
            let st = files::stamp(&path);
            let known = self.limits.get(&a.name).map(|(s, _)| *s);
            if known != Some(st) {
                match files::read_json(&path) {
                    JsonRead::Ok(v) => {
                        self.limits.insert(a.name.clone(), (st, parse_limit_readings(&v, st.map(|s| s.mtime_ms).unwrap_or(now))));
                    }
                    JsonRead::Corrupt => {}
                    JsonRead::Missing => {
                        self.limits.remove(&a.name);
                    }
                }
            }
            let mut readings = self.limits.get(&a.name).map(|(_, r)| r.clone()).unwrap_or_default();
            for c in self.jobs.values() {
                if let (Some(job), Some(live)) = (&c.job, &c.live) {
                    if job.account == a.name {
                        merge_readings(&mut readings, &live.readings);
                    }
                }
            }
            let at = readings.iter().map(|r| r.at).max().unwrap_or(0);
            let windows = (!readings.is_empty()).then(|| usage_windows(&readings));
            out.usage.push(account_usage(&a.name, windows.as_deref(), at, now));
        }
        out
    }
}

/// Direct, uncapped scan of live/starting claude-worker jobs and active worker sessions (VSM #01, P1-09).
/// Separate from UI display judging: any alive/unknown supervisor PID (even with a stale heartbeat)
/// or unreadable active job record fails closed so destructive account actions are blocked safely.
pub fn busy_accounts_live(root: &Path, now: i64, probe: &dyn ProcessProbe) -> Result<Vec<String>, String> {
    let snap = probe.snapshot();
    let p: &dyn ProcessProbe = match &snap {
        Some(s) => s,
        None => probe,
    };
    let mut busy = Vec::new();
    let jobs_dir = root.join("jobs");
    if jobs_dir.exists() {
        let rd = std::fs::read_dir(&jobs_dir).map_err(|e| format!("워커 작업 목록을 확인하지 못해 안전하게 중단했어요: {e}"))?;
        for e in rd.flatten() {
            let dir = e.path();
            let Some(name) = dir.file_name().and_then(|n| n.to_str()) else { continue };
            if !name.starts_with("cw-") {
                continue;
            }
            let status_path = dir.join("status.json");
            let status_read = files::read_json(&status_path);
            let job = match files::read_json(&dir.join("job.json")) {
                JsonRead::Ok(jv) => parse_job(&jv, name),
                // P1-09: unreadable/corrupt job.json on a non-terminal job fails closed!
                JsonRead::Corrupt => {
                    let clearly_closed = matches!(&status_read, JsonRead::Ok(sv) if matches!(parse_status(sv).state.as_str(), "Parked" | "Closed"));
                    if !clearly_closed {
                        return Err(format!("실행 중일 수 있는 워커 기록({name}/job.json)을 읽지 못해 안전하게 중단했어요"));
                    }
                    continue;
                }
                JsonRead::Missing => continue,
            };
            let Some(job) = job else { continue };
            let ss = files::stamp(&status_path);
            let is_busy = match status_read {
                JsonRead::Ok(sv) => {
                    let st = parse_status(&sv);
                    if matches!(st.state.as_str(), "Parked" | "Closed") {
                        false
                    } else {
                        let live = match st.supervisor {
                            Some((pid, created)) => same_process(p, pid, created, PROC_TOLERANCE_MS),
                            None => Liveness::Unknown,
                        };
                        // P1-09: any alive or unverifiable supervisor blocks deletion regardless of heartbeat staleness.
                        match live {
                            Liveness::Alive | Liveness::Unknown => true,
                            Liveness::Dead => matches!(judge(&st, live, None, ss.map(|s| s.mtime_ms).unwrap_or(job.created_ms), now).0, DispatchState::Running | DispatchState::Queued),
                        }
                    }
                }
                // Half-written status.json: fail-closed, treat as active!
                JsonRead::Corrupt => true,
                JsonRead::Missing => now - job.created_ms <= STARTING_LOST_MS && job.created_ms <= now + FUTURE_SLACK_MS,
            };
            if is_busy {
                busy.push(job.account);
            }
        }
    }
    // Also check active Claude sessions inside each configured worker account's config_dir.
    if let JsonRead::Ok(cfg) = files::read_json(&root.join("config.json")) {
        for acc in parse_accounts(&cfg) {
            let mut r = crate::claude::ClaudeReader::for_config_dir(&acc.config_dir, &acc.name);
            let scan = r.scan(now, p);
            if scan.leads.iter().any(|l| matches!(l.state, LeadState::Working | LeadState::NeedsInput)) {
                busy.push(acc.name);
            }
        }
    }
    busy.sort();
    busy.dedup();
    Ok(busy)
}

/// The folder name a job works in, for "who sent it" when no sender is known.
pub fn job_folder(job_cwd: Option<&str>) -> Option<String> {
    job_cwd.map(basename).filter(|b| !b.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use crate::probe::{FakeProbe, Proc};
    use serde_json::json;

    const NOW: i64 = 1_793_714_300_000;
    /// Milliseconds → Windows FILETIME ticks, as claude-worker records creation times.
    fn ft(ms: i64) -> u64 {
        ((ms + 11_644_473_600_000) as u64) * 10_000
    }

    fn status(state: &str, hb: i64) -> JobStatus {
        JobStatus { state: state.into(), supervisor: Some((41644, NOW - 3_600_000)), heartbeat_ms: Some(hb), started_ms: None, error: None }
    }

    #[test]
    fn accounts_come_from_config() {
        let a = parse_accounts(&json!({"claude_exe": "x", "accounts": {"worker2": {"config_dir": "C:/w2", "max_running": 10}, "bad": {}}}));
        assert_eq!(a, vec![CwAccount { name: "worker2".into(), config_dir: PathBuf::from("C:/w2") }]);
        assert!(parse_accounts(&json!({})).is_empty());
    }

    #[test]
    fn job_record_parsing_strips_the_long_path_prefix() {
        let j = parse_job(&json!({"id": "cw-20261103-1337-37b8", "name": "voc-R1", "session_id": "0f19", "account": "worker2", "cwd": r"\\?\C:\Users\me\VOC", "model": "opus", "effort": "high", "created_at": 1793713032}), "x").unwrap();
        assert_eq!(j.cwd.as_deref(), Some(r"C:\Users\me\VOC"));
        assert_eq!(j.created_ms, 1_793_713_032_000);
        let d = to_dispatch(&j, (DispatchState::Running, None, None));
        assert_eq!(d.dest.key, "cw:worker2");
        assert_eq!(d.dest.label, "클로드 워커 · worker2");
        assert_eq!(d.model.as_deref(), Some("Opus"));
        assert_eq!(d.task.as_deref(), Some("voc-R1"));
        assert!(d.origin_cwd.is_none(), "the worker's folder must not be used to guess the sender");
    }

    #[test]
    fn active_job_follows_its_supervisor() {
        let st = status("Active", NOW - 10_000);
        assert_eq!(judge(&st, Liveness::Alive, None, NOW, NOW).0, DispatchState::Running);
        // Supervisor gone without an end record: never "running".
        assert_eq!(judge(&st, Liveness::Dead, None, NOW, NOW).0, DispatchState::Lost);
        // Cannot inspect the process: the heartbeat decides.
        assert_eq!(judge(&st, Liveness::Unknown, None, NOW, NOW).0, DispatchState::Running);
        let stale = status("Active", NOW - HEARTBEAT_STALE_MS - 1_000);
        assert_eq!(judge(&stale, Liveness::Unknown, None, NOW, NOW).0, DispatchState::Lost);
        // A heartbeat from before the clock went back is no proof of life.
        let future = status("Active", NOW + 3_600_000);
        assert_eq!(judge(&future, Liveness::Unknown, None, NOW, NOW).0, DispatchState::Lost);
    }

    #[test]
    fn starting_job_is_lost_after_the_supervisor_deadline() {
        let mut st = status("Starting", 0);
        st.heartbeat_ms = None;
        st.supervisor = None;
        st.started_ms = Some(NOW - 30_000);
        assert_eq!(judge(&st, Liveness::Unknown, None, NOW, NOW).0, DispatchState::Running);
        st.started_ms = Some(NOW - STARTING_LOST_MS - 1_000);
        let (s, _, reason) = judge(&st, Liveness::Unknown, None, NOW, NOW);
        assert_eq!(s, DispatchState::Lost);
        assert_eq!(reason.as_deref(), Some("감독자가 시작되지 않음"));
    }

    #[test]
    fn parked_job_uses_the_last_turn_verdict() {
        let st = status("Parked", NOW - 60_000);
        assert_eq!(judge(&st, Liveness::Dead, Some(None), NOW, NOW), (DispatchState::Done, Some(NOW - 60_000), None));
        assert_eq!(judge(&st, Liveness::Dead, Some(Some("F-LIMIT".into())), NOW, NOW).0, DispatchState::QuotaStopped);
        let (s, _, r) = judge(&st, Liveness::Dead, Some(Some("F-CLAUDE-ERROR".into())), NOW, NOW);
        assert_eq!(s, DispatchState::Failed);
        assert_eq!(r.as_deref(), Some("오류로 끝남 (F-CLAUDE-ERROR)"));
        let mut closed = status("Closed", NOW - 60_000);
        closed.error = Some("F-WALL".into());
        assert_eq!(judge(&closed, Liveness::Dead, None, NOW, NOW).0, DispatchState::Failed);
        assert_eq!(judge(&status("Weird", NOW), Liveness::Alive, None, NOW, NOW).0, DispatchState::Lost);
    }

    #[test]
    fn limits_file_gives_five_hour_and_weekly() {
        let v = json!({"last": {"rateLimitType": "five_hour", "status": "allowed", "unifiedWindows": {"seven_day": {"resetsAt": 1793772000, "utilization": 0.03}, "five_hour": {"resetsAt": 1793725800, "utilization": 0.16}}}, "types": {"five_hour": {"status": "allowed"}}});
        let w = parse_limits(&v);
        assert_eq!(w.iter().map(|w| w.label.as_str()).collect::<Vec<_>>(), vec!["5시간", "주간"]);
        assert!((w[0].used_percent - 16.0).abs() < 0.01);
        assert_eq!(w[0].resets_at, Some(1_793_725_800_000));
        assert!(!w[0].reached);
        let full = json!({"last": {"rateLimitType": "seven_day", "status": "rejected", "unifiedWindows": {"seven_day": {"resetsAt": 1793772000, "utilization": 1.0}}}});
        assert!(parse_limits(&full)[0].reached);
        assert!(parse_limits(&json!({})).is_empty());
    }

    #[test]
    fn worker_usage_goes_stale_and_passed_resets_show_zero() {
        let w = parse_limits(&json!({"last": {"unifiedWindows": {"five_hour": {"resetsAt": 1793725800, "utilization": 0.16}, "seven_day": {"resetsAt": 1793772000, "utilization": 0.03}}}}));
        let a = account_usage("worker2", Some(&w), NOW - 60_000, NOW);
        assert_eq!(a.source, UsageSource::Live);
        assert_eq!(a.account_label, "클로드 워커 · worker2");
        // Hours later, after the 5-hour reset: 0 with a note, not the old 16%.
        let later = 1_793_725_800_000 + 60_000;
        let a = account_usage("worker2", Some(&w), NOW - 60_000, later);
        assert_eq!(a.source, UsageSource::Cached);
        assert_eq!(a.windows[0].used_percent, 0.0);
        assert!(a.windows[0].reset_text.as_deref().unwrap().starts_with("초기화 지남"));
        assert_eq!(account_usage("worker2", None, 0, NOW).source, UsageSource::Unavailable);
    }

    #[test]
    fn scanner_reads_jobs_status_turns_and_limits() {
        let d = TempDir::new("cw");
        let now = crate::time::now_ms();
        let sec = |ms: i64| ms / 1000;
        d.write("config.json", &json!({"accounts": {"worker2": {"config_dir": d.path().join("accounts/worker2").to_string_lossy()}}}).to_string());
        let job = |id: &str, name: &str, sid: &str, at: i64| json!({"id": id, "name": name, "session_id": sid, "account": "worker2", "cwd": "C:\\VOC", "model": "opus", "effort": "high", "created_at": sec(at)}).to_string();
        // Running: supervisor alive.
        d.write("jobs/cw-20261103-1337-0001/job.json", &job("cw-20261103-1337-0001", "voc-R1", "s-run", now - 600_000));
        d.write("jobs/cw-20261103-1337-0001/status.json", &json!({"state": "Active", "supervisor": {"pid": 41644, "created": ft(now - 600_000)}, "heartbeat": sec(now - 5_000), "turn": 1}).to_string());
        // Supervisor crashed: pid now belongs to another process.
        d.write("jobs/cw-20261103-1337-0002/job.json", &job("cw-20261103-1337-0002", "voc-H1", "s-dead", now - 600_000));
        d.write("jobs/cw-20261103-1337-0002/status.json", &json!({"state": "Active", "supervisor": {"pid": 5000, "created": ft(now - 600_000)}, "heartbeat": sec(now - 5_000)}).to_string());
        // Parked after a failed turn.
        d.write("jobs/cw-20261103-1337-0003/job.json", &job("cw-20261103-1337-0003", "probe", "s-parked", now - 900_000));
        d.write("jobs/cw-20261103-1337-0003/status.json", &json!({"state": "Parked", "supervisor": null, "heartbeat": sec(now - 800_000)}).to_string());
        d.write("jobs/cw-20261103-1337-0003/turns/000001/result.json", &json!({"error": null}).to_string());
        d.write("jobs/cw-20261103-1337-0003/turns/000002/result.json", &json!({"error": "F-LIMIT"}).to_string());
        // Not a job folder.
        d.write("jobs/notes/job.json", "{}");
        d.write("accounts/worker2.limits.json", &json!({"last": {"unifiedWindows": {"five_hour": {"resetsAt": sec(now + 3_600_000), "utilization": 0.16}, "seven_day": {"resetsAt": sec(now + 86_400_000), "utilization": 0.03}}}}).to_string());
        let probe = FakeProbe::default().with(41644, Proc::Alive { created_ms: now - 600_000 }).with(5000, Proc::Alive { created_ms: now - 1_000 });
        let mut s = ClaudeWorkerScanner::new(d.path().to_path_buf());
        let out = s.scan(now, &probe);
        let by = |id: &str| out.dispatches.iter().find(|x| x.id == id).unwrap().state;
        assert_eq!(out.dispatches.len(), 3);
        assert_eq!(by("cw-20261103-1337-0001"), DispatchState::Running);
        assert_eq!(by("cw-20261103-1337-0002"), DispatchState::Lost);
        assert_eq!(by("cw-20261103-1337-0003"), DispatchState::QuotaStopped);
        assert_eq!(out.sessions.get("s-run"), Some(&("cw-20261103-1337-0001".to_string(), Some("voc-R1".to_string()))));
        assert_eq!(out.usage.len(), 1);
        assert_eq!(out.usage[0].windows.len(), 2);
        // Half-written status keeps the last snapshot; the job does not drop to lost.
        d.write("jobs/cw-20261103-1337-0001/status.json", "{\"state\": \"Act");
        let out = s.scan(now, &probe);
        assert_eq!(out.dispatches.iter().find(|x| x.id == "cw-20261103-1337-0001").unwrap().state, DispatchState::Running);
        // The parked job is reused from memory (no re-read) and still names its session.
        assert_eq!(out.dispatches.iter().find(|x| x.id == "cw-20261103-1337-0003").unwrap().state, DispatchState::QuotaStopped);
        assert!(out.sessions.contains_key("s-parked"));
        // `send` wakes it: claude-worker replaces status.json by rename, which changes the job
        // folder's time, so the cached verdict is dropped at once.
        std::thread::sleep(std::time::Duration::from_millis(20));
        let dir = d.path().join("jobs/cw-20261103-1337-0003");
        std::fs::write(dir.join("status.json.tmp"), json!({"state": "Active", "supervisor": {"pid": 41644, "created": ft(now - 600_000)}, "heartbeat": sec(now - 1_000), "turn": 3}).to_string()).unwrap();
        std::fs::rename(dir.join("status.json.tmp"), dir.join("status.json")).unwrap();
        let out = s.scan(now, &probe);
        assert_eq!(out.dispatches.iter().find(|x| x.id == "cw-20261103-1337-0003").unwrap().state, DispatchState::Running);
    }

    /// worker2's real file on 2026-11-11 15:13 KST. The weekly window had rolled over at 15:00:
    /// `types.seven_day` still holds last week's rejection (resets 15:00, 100%), while `last` says
    /// the new week is at 9% and allowed. The 5-hour window really is used up until 20:00.
    #[test]
    fn last_weeks_rejection_does_not_mark_the_new_week_used_up() {
        let v = json!({
            "last": {"isUsingOverage": false, "overageDisabledReason": "org_level_disabled", "overageStatus": "rejected", "rateLimitType": "five_hour", "resetsAt": 1794394800u64, "status": "rejected",
                "unifiedWindows": {
                    "five_hour": {"resetsAt": 1794394800u64, "status": "rejected", "surpassedThreshold": 1, "utilization": 1.04},
                    "seven_day": {"resetsAt": 1794981600u64, "status": "allowed", "utilization": 0.09},
                    "seven_day_overage_included": {"resetsAt": 1794981600u64, "status": "allowed", "utilization": 0.16}}},
            "types": {
                "five_hour": {"rateLimitType": "five_hour", "resetsAt": 1794394800u64, "status": "rejected",
                    "unifiedWindows": {"five_hour": {"resetsAt": 1794394800u64, "status": "rejected", "utilization": 1.04}, "seven_day": {"resetsAt": 1794981600u64, "status": "allowed", "utilization": 0.09}}},
                "seven_day": {"rateLimitType": "seven_day", "resetsAt": 1794376800u64, "status": "rejected",
                    "unifiedWindows": {"five_hour": {"resetsAt": 1794358200u64, "status": "allowed", "utilization": 0.89}, "seven_day": {"resetsAt": 1794376800u64, "status": "rejected", "surpassedThreshold": 1, "utilization": 1}, "seven_day_overage_included": {"resetsAt": 1794376800u64, "status": "allowed", "utilization": 0.54}}}}
        });
        let w = parse_limits(&v);
        assert!(!w[1].reached, "the new week is at 9%, not used up");
        // Only the windows that can stop the worker; the overage-included figure never did
        // (last week it read 54% while 주간 was rejected at 100%).
        assert_eq!(w.iter().map(|w| w.label.as_str()).collect::<Vec<_>>(), vec!["5시간", "주간"]);
        assert!(w[0].reached, "5-hour is used up until 20:00");
        assert_eq!(w[0].resets_at, Some(1_794_394_800_000));
        assert!((w[1].used_percent - 9.0).abs() < 0.01);
        assert_eq!(w[1].resets_at, Some(1_794_981_600_000));
        // An older file without per-window status: a `types` rejection counts only for the same window.
        let old = json!({"last": {"rateLimitType": "five_hour", "status": "allowed", "unifiedWindows": {"seven_day": {"resetsAt": 1794981600u64, "utilization": 0.09}}},
            "types": {"seven_day": {"rateLimitType": "seven_day", "status": "rejected", "resetsAt": 1794376800u64, "unifiedWindows": {"seven_day": {"resetsAt": 1794376800u64, "utilization": 1}}}}});
        assert!(!parse_limits(&old)[0].reached);
        let same = json!({"last": {"rateLimitType": "five_hour", "status": "allowed", "unifiedWindows": {"seven_day": {"resetsAt": 1794376800u64, "utilization": 1}}},
            "types": {"seven_day": {"rateLimitType": "seven_day", "status": "rejected", "resetsAt": 1794376800u64, "unifiedWindows": {"seven_day": {"resetsAt": 1794376800u64, "utilization": 1}}}}});
        assert!(parse_limits(&same)[0].reached);
    }

    /// claude-worker writes `limits.json` only when a turn ends, so a long turn froze the numbers
    /// (2026-11-11: 11% → 104% inside one 11-minute turn, the file changed once at its end). A
    /// running job's own `stream.jsonl` carries each `rate_limit_event` as it happens.
    #[test]
    fn a_running_turn_updates_worker_usage_before_it_ends() {
        let d = TempDir::new("cw-live");
        let now = crate::time::now_ms();
        let sec = |ms: i64| ms / 1000;
        let (five, week) = (sec(now + 4 * 3_600_000), sec(now + 6 * 86_400_000));
        d.write("config.json", &json!({"accounts": {"worker2": {"config_dir": d.path().join("accounts/worker2").to_string_lossy()}}}).to_string());
        d.write("jobs/cw-20261111-1502-70ff/job.json", &json!({"id": "cw-20261111-1502-70ff", "name": "long", "account": "worker2", "created_at": sec(now - 600_000)}).to_string());
        d.write("jobs/cw-20261111-1502-70ff/status.json", &json!({"state": "Active", "supervisor": {"pid": 41644, "created": ft(now - 600_000)}, "heartbeat": sec(now - 5_000), "turn": 1}).to_string());
        // The account file from the previous turn's end.
        d.write("accounts/worker2.limits.json", &json!({"last": {"rateLimitType": "five_hour", "status": "allowed", "unifiedWindows": {"five_hour": {"resetsAt": five, "status": "allowed", "utilization": 0.11}, "seven_day": {"resetsAt": week, "status": "allowed", "utilization": 0.01}}}}).to_string());
        let event = |five_use: f64, week_use: f64, status: &str| {
            json!({"type": "rate_limit_event", "rate_limit_info": {"status": status, "resetsAt": five, "rateLimitType": "five_hour", "unifiedWindows": {"five_hour": {"utilization": five_use, "resetsAt": five, "status": status}, "seven_day": {"utilization": week_use, "resetsAt": week, "status": "allowed"}}}}).to_string() + "\n"
        };
        d.write("jobs/cw-20261111-1502-70ff/turns/000001/stream.jsonl", &(json!({"type": "system", "subtype": "init"}).to_string() + "\n" + &event(0.39, 0.03, "allowed")));
        d.append("jobs/cw-20261111-1502-70ff/turns/000001/stream.jsonl", &event(0.41, 0.03, "allowed"));
        let probe = FakeProbe::default().with(41644, Proc::Alive { created_ms: now - 600_000 });
        let mut s = ClaudeWorkerScanner::new(d.path().to_path_buf());
        let out = s.scan(now, &probe);
        let w = &out.usage[0].windows;
        assert!((w[0].used_percent - 41.0).abs() < 0.01, "5-hour from the running turn, got {}", w[0].used_percent);
        assert!((w[1].used_percent - 3.0).abs() < 0.01, "weekly from the running turn, got {}", w[1].used_percent);
        // The turn hits the limit: shown at once, not after the turn ends.
        d.append("jobs/cw-20261111-1502-70ff/turns/000001/stream.jsonl", &event(1.04, 0.09, "rejected"));
        let out = s.scan(now + 3_000, &probe);
        assert!(out.usage[0].windows[0].reached);
        assert!((out.usage[0].windows[1].used_percent - 9.0).abs() < 0.01);
        // A newer window in the account file wins over a stream line from the window before it.
        let (five2, week2) = (five + 5 * 3_600, week + 7 * 86_400);
        d.write("accounts/worker2.limits.json", &json!({"last": {"rateLimitType": "five_hour", "status": "allowed", "unifiedWindows": {"five_hour": {"resetsAt": five2, "status": "allowed", "utilization": 0.02}, "seven_day": {"resetsAt": week2, "status": "allowed", "utilization": 0.0}}}}).to_string());
        let out = s.scan(now + 6_000, &probe);
        let w = &out.usage[0].windows;
        assert!(!w[0].reached);
        assert!((w[0].used_percent - 2.0).abs() < 0.01);
        assert_eq!(w[0].resets_at, Some(five2 * 1000));
    }

    fn reading(key: &str, used: f64, resets_at: i64, rejected: bool, at: i64) -> WindowReading {
        WindowReading { key: key.into(), used, resets_at: Some(resets_at), rejected, at }
    }

    /// worker2 on 2026-11-13: a limit reset pass dropped 5-hour and weekly to 0 without moving
    /// `resetsAt`, and the shared copy kept 6%·50% from older readings of the same windows.
    #[test]
    fn a_reset_pass_lowers_use_within_the_same_window() {
        let mut into = vec![reading("seven_day", 0.50, 1_794_981_600, false, NOW - 3_600_000)];
        merge_readings(&mut into, &[reading("seven_day", 0.0, 1_794_981_600, false, NOW)]);
        assert_eq!(into, vec![reading("seven_day", 0.0, 1_794_981_600, false, NOW)]);
        // The same pass seen the other way round: the account file read first, a stopped job's
        // older stream reading folded in after it.
        let mut into = vec![reading("five_hour", 0.0, 1_794_394_800, false, NOW)];
        merge_readings(&mut into, &[reading("five_hour", 0.06, 1_794_394_800, false, NOW - 3_600_000)]);
        assert_eq!(into, vec![reading("five_hour", 0.0, 1_794_394_800, false, NOW)]);
    }

    #[test]
    fn an_older_reading_arriving_late_does_not_pull_use_down() {
        let mut into = vec![reading("five_hour", 0.41, 1_794_394_800, false, NOW)];
        merge_readings(&mut into, &[reading("five_hour", 0.11, 1_794_394_800, false, NOW - 600_000)]);
        assert_eq!(into, vec![reading("five_hour", 0.41, 1_794_394_800, false, NOW)]);
    }

    #[test]
    fn a_newer_allowed_reading_clears_a_used_up_window() {
        let mut into = vec![reading("five_hour", 1.04, 1_794_394_800, true, NOW - 60_000)];
        merge_readings(&mut into, &[reading("five_hour", 0.0, 1_794_394_800, false, NOW)]);
        assert_eq!(into, vec![reading("five_hour", 0.0, 1_794_394_800, false, NOW)]);
        // An older rejection arriving late does not bring the mark back.
        merge_readings(&mut into, &[reading("five_hour", 1.04, 1_794_394_800, true, NOW - 60_000)]);
        assert!(!into[0].rejected);
    }

    #[test]
    fn a_later_reset_still_starts_a_new_window() {
        // Even when the new window's reading is stamped earlier, a later reset names the newer window.
        let mut into = vec![reading("five_hour", 1.04, 1_794_394_800, true, NOW)];
        merge_readings(&mut into, &[reading("five_hour", 0.02, 1_794_394_800 + 5 * 3_600, false, NOW - 1_000)]);
        assert_eq!(into, vec![reading("five_hour", 0.02, 1_794_394_800 + 5 * 3_600, false, NOW - 1_000)]);
        // And an earlier reset never replaces it.
        merge_readings(&mut into, &[reading("five_hour", 0.9, 1_794_394_800, true, NOW + 1_000)]);
        assert_eq!(into[0].resets_at, Some(1_794_394_800 + 5 * 3_600));
        assert!((into[0].used - 0.02).abs() < 1e-9);
    }

    #[test]
    fn two_readings_stamped_at_the_same_time_take_the_higher_use() {
        let mut into = vec![reading("seven_day", 0.09, 1_794_981_600, true, NOW)];
        merge_readings(&mut into, &[reading("seven_day", 0.03, 1_794_981_600, false, NOW)]);
        assert_eq!(into, vec![reading("seven_day", 0.09, 1_794_981_600, true, NOW)]);
        merge_readings(&mut into, &[reading("seven_day", 0.12, 1_794_981_600, false, NOW)]);
        assert_eq!(into, vec![reading("seven_day", 0.12, 1_794_981_600, true, NOW)]);
    }
}
