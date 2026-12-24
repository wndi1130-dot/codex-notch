//! Gemini: Antigravity (`agy`) worker receipts and web Gemini jobs and usage.
//!
//! Antigravity's percentages come from the `agy` usage probe (`probes.rs`); a worker receipt that
//! hit a limit only marks a "used up" window until the next probe answers.
//!
//! Web Gemini jobs: `work/gemini-web-jobs/<id>/job.json`, plus `state/gemini-web/active/<id>.json`
//! (pid) only while the ask runs. A job with no outcome and no live pid is Lost, never Running.
//! Web usage: `state/gemini-web/usage.json`, written by the lane from gemini.google.com/usage right
//! after it used Gemini, and never otherwise (user 2026-10-28 「웹 제미나이는 딱 쓸때만 업데이트」).

use crate::files::{self, JsonRead, Stamp};
use crate::probe::{run_liveness, Liveness, ProcessProbe};
use crate::state::{Destination, Dispatch, DispatchState, Lane, UsageWindow, Vendor};
use crate::text::{mask_email, pretty_model, short, short_hash};
use crate::time::parse_iso_ms;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Who the Antigravity CLI ran as, from one of its run logs (`~/.gemini/antigravity-cli/log/cli-*.log`).
/// Every `agy` run writes one — Relay's own usage read, a worker, a consult — so a switch shows up
/// with the next run of any of them. The usage answer itself names no account (2026-11-26: the
/// sign-out at 14:15 and the new account at 14:18 sat in these logs for an hour while Relay still
/// showed the old account's 「소진」).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgyLogin {
    /// `key` is a short hash of the address (never the address itself); `label` the masked address.
    SignedIn { key: String, label: String },
    SignedOut,
}

/// The login one log shows. `settled`: the run has ended (the file stopped changing), so a log with
/// no sign-in line means signed out rather than "not there yet". A run that warned 「not logged
/// into」 and then signed in silently counts as signed in.
pub fn agy_login_from_log(text: &str, settled: bool) -> Option<AgyLogin> {
    const OK: &str = "authenticated successfully as ";
    if let Some(i) = text.rfind(OK) {
        let addr: String = text[i + OK.len()..].chars().take_while(|c| !c.is_whitespace() && *c != ',').collect();
        if addr.contains('@') {
            return Some(AgyLogin::SignedIn { key: format!("agy:{}", short_hash(&addr.to_lowercase())), label: mask_email(&addr) });
        }
    }
    // 「not logged into Antigravity」 alone is also printed by healthy runs a moment before their
    // silent sign-in (2026-11-26 15:13 log); only a run that gave up says 「silent auth failed」 or
    // 「auth timed out」 (14:15 log, the sign-out).
    let gave_up = text.contains("silent auth failed") || text.contains("auth timed out");
    (settled && gave_up && text.contains("not logged into Antigravity")).then_some(AgyLogin::SignedOut)
}

/// Newest logs looked at per change: a run that is still starting has no login line yet.
const LOGIN_LOGS: usize = 4;
/// A log untouched this long belongs to a run that has ended.
const LOG_SETTLED_MS: i64 = 90_000;
/// The login line comes within the first few kilobytes; long runs grow to megabytes.
const LOG_HEAD_BYTES: u64 = 256 * 1024;

/// Follows the CLI's log folder. The folder (2000+ files) is listed only when its own time changes,
/// i.e. when a run starts; the few newest files are re-checked by size and time every look.
pub struct AgyLoginWatch {
    dir: PathBuf,
    dir_stamp: Option<Option<Stamp>>,
    newest: Vec<PathBuf>,
    /// Per file: the stamp it was read at, whether it had settled, and what it said.
    read: HashMap<PathBuf, (Option<Stamp>, bool, Option<AgyLogin>)>,
}

impl AgyLoginWatch {
    pub fn new(home: &Path) -> Self {
        Self { dir: home.join(".gemini").join("antigravity-cli").join("log"), dir_stamp: None, newest: Vec::new(), read: HashMap::new() }
    }

    /// The login of the newest run that says one, or None when no log says anything yet.
    pub fn poll(&mut self, now: i64) -> Option<AgyLogin> {
        let st = files::stamp(&self.dir);
        if self.dir_stamp != Some(st) {
            self.dir_stamp = Some(st);
            let mut names: Vec<String> = std::fs::read_dir(&self.dir)
                .map(|rd| rd.flatten().filter_map(|e| e.file_name().into_string().ok()).filter(|n| n.starts_with("cli-") && n.ends_with(".log")).collect())
                .unwrap_or_default();
            // cli-YYYYMMDD_HHMMSS.log: the name sorts by start time.
            names.sort_unstable_by(|a, b| b.cmp(a));
            self.newest = names.into_iter().take(LOGIN_LOGS).map(|n| self.dir.join(n)).collect();
            let keep: Vec<PathBuf> = self.newest.clone();
            self.read.retain(|p, _| keep.contains(p));
        }
        for path in self.newest.clone() {
            let st = files::stamp(&path);
            let settled = st.is_some_and(|s| now - s.mtime_ms > LOG_SETTLED_MS);
            let fresh = self.read.get(&path).is_some_and(|(s, was_settled, _)| *s == st && *was_settled == settled);
            if !fresh {
                let said = read_head(&path, LOG_HEAD_BYTES).and_then(|t| agy_login_from_log(&t, settled));
                self.read.insert(path.clone(), (st, settled, said));
            }
            if let Some((_, _, Some(login))) = self.read.get(&path) {
                return Some(login.clone());
            }
        }
        None
    }
}

/// The first `max` bytes of a file as text (lossy), or None when it cannot be opened.
fn read_head(path: &Path, max: u64) -> Option<String> {
    use std::io::Read;
    let f = std::fs::File::open(path).ok()?;
    let mut buf = Vec::new();
    f.take(max).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// The Google account signed in to the web-Gemini lane's own Chrome, from Chrome's
/// `Default/Preferences` (`account_info`: id and address, no tokens). AI Studio runs in the same
/// Chrome, so this is its account too. (key = short hash of the account id, label = masked address)
pub fn web_account(prefs: &Value) -> Option<(String, String)> {
    let a = prefs["account_info"].as_array()?.first()?;
    let id = a["gaia"].as_str().or(a["account_id"].as_str()).filter(|s| !s.is_empty())?;
    let label = a["email"].as_str().map(mask_email).unwrap_or_else(|| "Google 계정".into());
    Some((format!("web:{}", short_hash(id)), label))
}

/// Distinguishes signed-in, explicitly signed-out (`account_info: []`), and unknown/missing (VSM #15).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WebAccount {
    SignedIn(String, String),
    SignedOut,
}

pub fn web_account_state(prefs: &Value) -> Option<WebAccount> {
    let arr = prefs.get("account_info")?.as_array()?;
    if arr.is_empty() {
        return Some(WebAccount::SignedOut);
    }
    web_account(prefs).map(|(k, l)| WebAccount::SignedIn(k, l))
}

const RECENT_MS: i64 = crate::harness::RECENT_MS;
/// A job file this fresh with no pid file yet is still starting.
const STARTING_MS: i64 = 15_000;
/// A web quota message with no readable reset time is shown at most this long.
const WEB_QUOTA_MAX_MS: i64 = 24 * 3600 * 1000;

/// `Resets in 137h49m23s` / `Resets in 2d3h` → milliseconds.
pub fn resets_in_ms(text: &str) -> Option<i64> {
    let i = text.find("Resets in ")?;
    let rest = &text[i + "Resets in ".len()..];
    let mut total: i64 = 0;
    let mut num = String::new();
    let mut any = false;
    for c in rest.chars() {
        if c.is_ascii_digit() {
            num.push(c);
            continue;
        }
        let unit = match c {
            'd' => 86_400_000,
            'h' => 3_600_000,
            'm' => 60_000,
            's' => 1_000,
            _ => break,
        };
        let n: i64 = num.parse().ok()?;
        total += n * unit;
        num.clear();
        any = true;
    }
    any.then_some(total)
}

fn is_quota(text: &str) -> bool {
    let l = text.to_lowercase();
    l.contains("resource_exhausted") || l.contains("quota reached") || l.contains("code 429") || crate::text::looks_like_quota(text)
}

/// Newest receipt per model; a quota stop whose reset has not passed is a used-up window
/// (「막힘 · Argon 높음」), returned with the receipt's time so the engine can drop it once a
/// later usage probe has answered.
pub fn agy_stops(receipts: &[(i64, Value)], now: i64) -> Vec<(i64, UsageWindow)> {
    let mut newest: HashMap<String, (i64, &Value)> = HashMap::new();
    for (mtime, r) in receipts {
        let model = r["model"].as_str().unwrap_or("agy").to_string();
        if newest.get(&model).map(|(m, _)| mtime > m).unwrap_or(true) {
            newest.insert(model, (*mtime, r));
        }
    }
    let mut out: Vec<(i64, UsageWindow)> = newest
        .into_iter()
        .filter_map(|(model, (mtime, r))| {
            let tail = format!("{}\n{}", r["stderr_tail"].as_str().unwrap_or(""), r["stdout_tail"].as_str().unwrap_or(""));
            if !is_quota(&tail) {
                return None;
            }
            let reset = resets_in_ms(&tail).map(|d| mtime + d);
            match reset {
                Some(at) if at > now => {
                    Some((mtime, UsageWindow { label: format!("막힘 · {}", pretty_model(&model)), used_percent: 100.0, resets_at: Some(at), reset_text: None, reached: true, observed_at: None }))
                }
                _ => None,
            }
        })
        .collect();
    out.sort_by(|a, b| a.1.label.cmp(&b.1.label));
    out
}

/// `state/gemini-web/usage.json` → 「웹 5시간」「웹 주간」, each stamped with when it was read.
pub fn web_usage_windows(v: &Value) -> Vec<UsageWindow> {
    let Some(at) = v["observedMs"].as_i64() else { return Vec::new() };
    [("fiveHour", "웹 5시간"), ("weekly", "웹 주간")]
        .iter()
        .filter_map(|(key, label)| {
            let b = &v[*key];
            let used = b["used"].as_f64()?.clamp(0.0, 100.0) as f32;
            let resets_at = b["resetsAt"].as_i64();
            Some(UsageWindow {
                label: (*label).into(),
                used_percent: used,
                resets_at,
                reset_text: if resets_at.is_none() { b["resetText"].as_str().map(|t| short(t, 32)) } else { None },
                reached: used >= 100.0,
                observed_at: Some(at),
            })
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq)]
pub struct WebJob {
    pub id: String,
    pub started_ms: i64,
    pub finished_ms: Option<i64>,
    pub outcome: Option<String>,
    pub model_label: Option<String>,
    pub requested_model: Option<String>,
    pub mode: Option<String>,
    pub quota: Option<String>,
    pub limit_note: Option<String>,
    pub file_ms: i64,
    /// The asking session and its folder (`sessionId`, `cwd`; written since 2026-10-29).
    pub session_id: Option<String>,
    pub cwd: Option<String>,
}

pub fn parse_job(v: &Value, file_ms: i64) -> Option<WebJob> {
    let s = |k: &str| v[k].as_str().map(str::trim).filter(|x| !x.is_empty()).map(str::to_string);
    Some(WebJob {
        id: s("id")?,
        started_ms: v["startedAt"].as_str().and_then(parse_iso_ms).unwrap_or(file_ms),
        finished_ms: v["finishedAt"].as_str().and_then(parse_iso_ms),
        outcome: s("outcome"),
        model_label: s("modelLabel"),
        requested_model: v["requested"]["model"].as_str().map(str::to_string),
        mode: s("mode"),
        quota: s("quota"),
        limit_note: s("limitNote"),
        file_ms,
        session_id: s("sessionId"),
        cwd: s("cwd"),
    })
}

fn outcome_words(o: &str) -> &'static str {
    match o {
        "busy" => "다른 요청이 쓰는 중이라 못 보냄",
        "cdp_down" => "전용 크롬이 응답하지 않음",
        "login_required" => "구글 로그인이 필요함",
        "no_composer" => "입력창을 찾지 못함",
        "notice_pending" => "페이지 공지를 먼저 확인해야 함",
        "model_unavailable" => "요청한 모델을 고를 수 없음",
        "not_sent" | "no_send_button" => "보내지 못함",
        "timeout_partial" => "시간 초과 · 일부 답만 받음",
        "timeout_empty" => "시간 초과 · 답 없음",
        "send_ambiguous" => "보냈는지 불확실 · 다시 보내지 않음",
        "page_unresponsive" => "페이지가 응답하지 않음",
        _ => "실패로 끝남",
    }
}

/// With no pid to check, a job counts as alive only while its files keep changing: a leftover
/// active file once kept a job 「도는 중」 for up to 12 hours (2026-11-14 review).
pub const UNKNOWN_QUIET_MS: i64 = 10 * 60_000;

pub fn quiet_unknown(active_ms: Option<i64>, job_ms: i64, now: i64) -> Liveness {
    let last = active_ms.unwrap_or(0).max(job_ms);
    if now - last <= UNKNOWN_QUIET_MS { Liveness::Unknown } else { Liveness::Dead }
}

/// What a job is doing. `live` is the liveness of the pid in its active file, None when there is no
/// active file. Only a missing file gets the short "still starting" grace; a dead pid never does.
pub fn classify_job(j: &WebJob, live: Option<Liveness>, now: i64) -> (DispatchState, Option<i64>, Option<String>) {
    let ended = Some(j.finished_ms.unwrap_or(j.file_ms));
    if let Some(o) = j.outcome.as_deref() {
        return match o {
            "completed" => (DispatchState::Done, ended, None),
            "needs_confirmation" => (DispatchState::Done, ended, Some("Gemini 페이지에서 확인을 기다림".into())),
            "quota_exhausted" => (DispatchState::QuotaStopped, ended, Some("웹 제미나이 한도 소진".into())),
            "model_unavailable" if j.limit_note.is_some() => (DispatchState::QuotaStopped, ended, Some("모델 한도 소진".into())),
            other => (DispatchState::Failed, ended, Some(outcome_words(other).into())),
        };
    }
    match live {
        Some(Liveness::Alive) | Some(Liveness::Unknown) => (DispatchState::Running, None, None),
        None if now - j.file_ms <= STARTING_MS => (DispatchState::Running, None, Some("시작 준비 중".into())),
        _ => (DispatchState::Lost, ended, Some("끝 기록 없이 멈춤".into())),
    }
}

pub fn job_dispatch(j: &WebJob, state: DispatchState, ended_at: Option<i64>, reason: Option<String>, task: Option<String>) -> Dispatch {
    let model = j.requested_model.clone().unwrap_or_else(|| "gemini".into());
    let label = match &j.model_label {
        Some(m) => format!("Gemini {m} · 웹"),
        None => format!("{} · 웹", pretty_model(&format!("gemini-{model}"))),
    };
    Dispatch {
        id: format!("gemini-web/{}", j.id),
        from_lead: j.session_id.clone(),
        origin_cwd: j.cwd.clone(),
        lane: Lane::WebGemini,
        dest: Destination { key: format!("gweb:{}", model.to_lowercase()), label, lane: Lane::WebGemini, vendor: Some(Vendor::Google), provider: None },
        model: j.model_label.clone(),
        effort: None,
        task: task.or_else(|| Some(if j.mode.as_deref() == Some("work") { "파일 작업".into() } else { "질문".into() })),
        state,
        started_at: j.started_ms,
        ended_at,
        reason,
        rerouted_from: None,
        from_hint: None,
        tokens: None,
    }
}

/// Web quota window from the newest quota stop, unless a later job got through or the usage page
/// was read after it (`usage_read_at`).
pub fn web_window(jobs: &[WebJob], now: i64, usage_read_at: Option<i64>) -> Option<UsageWindow> {
    let stop = jobs.iter().filter(|j| j.outcome.as_deref() == Some("quota_exhausted")).max_by_key(|j| j.started_ms)?;
    let stop_at = stop.finished_ms.unwrap_or(stop.file_ms);
    if jobs.iter().any(|j| j.outcome.as_deref() == Some("completed") && j.started_ms > stop.started_ms) || usage_read_at.is_some_and(|r| r >= stop_at) {
        return None;
    }
    let quota = stop.quota.clone().unwrap_or_default();
    let resets_at = resets_in_ms(&quota).map(|d| stop_at + d);
    match resets_at {
        Some(at) if at <= now => None,
        None if now - stop_at > WEB_QUOTA_MAX_MS => None,
        _ => Some(UsageWindow {
            label: "웹 한도".into(),
            used_percent: 100.0,
            resets_at,
            reset_text: if resets_at.is_none() && !quota.is_empty() { Some(short(&quota, 32)) } else { None },
            reached: true,
            observed_at: Some(stop_at),
        }),
    }
}

fn first_line(path: &Path) -> Option<String> {
    let text = files::read_trimmed(path, 2048)?;
    text.lines().map(|l| l.trim().trim_start_matches('#').trim()).find(|l| !l.is_empty()).map(|l| short(l, 40))
}

pub struct GeminiScan {
    pub dispatches: Vec<Dispatch>,
    /// Antigravity quota stops from worker receipts, with the receipt's time.
    pub agy_stops: Vec<(i64, UsageWindow)>,
    /// Web Gemini: the usage page as last read, or a quota stop newer than that read.
    pub web: Vec<UsageWindow>,
    /// A worker receipt was added or rewritten since the last scan: Antigravity was just used.
    pub receipts_changed: bool,
    /// The Google account of the lane's Chrome (web Gemini and AI Studio), when Chrome recorded one.
    pub web_account: Option<(String, String)>,
    /// Full web Chrome account state including explicit sign-out (`account_info: []`).
    pub web_account_state: Option<WebAccount>,
}

/// A web Gemini job file: (stamp it was read at, the job, its session prompt, settled).
type JobEntry = (Option<Stamp>, Option<WebJob>, Option<String>, bool);

const DIR_SWEEP_MS: i64 = 30_000;
/// Receipts older than 8 days can never carry a future quota reset; skip parsing them on cold start.
const RECEIPT_MAX_AGE_MS: i64 = 8 * 86_400_000;

pub struct GeminiReader {
    root: PathBuf,
    jobs: HashMap<PathBuf, JobEntry>,
    jobs_dir_stamp: Option<Option<Stamp>>,
    jobs_dir_scan_at: i64,
    jobs_dirs: Vec<PathBuf>,
    receipts_dir_stamp: Option<Option<Stamp>>,
    receipts_dir_scan_at: i64,
    receipts_primed: bool,
    /// Per receipt file: (stamp, parsed value). None value means corrupt/re-try next sweep (VSM #17).
    receipt_cache: HashMap<PathBuf, (Stamp, Option<Value>)>,
    receipts: Vec<(i64, Value)>,
    usage: (Option<Stamp>, Vec<UsageWindow>),
    prefs: (Option<Stamp>, Option<WebAccount>),
}

impl GeminiReader {
    pub fn new(harness_root: PathBuf) -> Self {
        Self {
            root: harness_root,
            jobs: HashMap::new(),
            jobs_dir_stamp: None,
            jobs_dir_scan_at: i64::MIN / 2,
            jobs_dirs: Vec::new(),
            receipts_dir_stamp: None,
            receipts_dir_scan_at: i64::MIN / 2,
            receipts_primed: false,
            receipt_cache: HashMap::new(),
            receipts: Vec::new(),
            usage: (None, Vec::new()),
            prefs: (None, None),
        }
    }

    /// Chrome rewrites `Preferences` while it runs: read again only when it changed, and keep the
    /// last good answer while it is being replaced. Empty `account_info: []` marks explicit sign-out.
    fn load_web_account(&mut self) {
        let path = self.root.join("state").join("gemini-web").join("chrome-profile").join("Default").join("Preferences");
        let st = files::stamp(&path);
        if st == self.prefs.0 {
            return;
        }
        match files::read_json(&path) {
            JsonRead::Ok(v) => {
                self.prefs.0 = st;
                if let Some(state) = web_account_state(&v) {
                    self.prefs.1 = Some(state);
                }
            }
            JsonRead::Corrupt => {}
            JsonRead::Missing => self.prefs = (None, None),
        }
    }

    /// True when any receipt was added, removed, or modified after the first look.
    /// Uses directory stamp + `entry_stamp` + per-file cache (avoids 634 file opens every 3s,
    /// while catching in-place content edits at same count/max_mtime — VSM #17).
    fn load_receipts(&mut self, now: i64) -> bool {
        let dir = self.root.join("work").join("gemini-worker").join("receipts");
        let dir_st = files::stamp(&dir);
        let dir_changed = self.receipts_dir_stamp != Some(dir_st);
        let sweep_due = now - self.receipts_dir_scan_at >= DIR_SWEEP_MS || now < self.receipts_dir_scan_at;
        let has_retry = self.receipt_cache.values().any(|(_, v)| v.is_none());
        if self.receipts_primed && !dir_changed && !sweep_due && !has_retry {
            return false;
        }
        self.receipts_dir_stamp = Some(dir_st);
        self.receipts_dir_scan_at = now;
        let mut seen = std::collections::HashSet::with_capacity(self.receipt_cache.len());
        let mut changed = false;
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.extension().and_then(|x| x.to_str()) != Some("json") {
                    continue;
                }
                let Some(st) = files::entry_stamp(&e) else { continue };
                if now - st.mtime_ms > RECEIPT_MAX_AGE_MS {
                    continue;
                }
                seen.insert(p.clone());
                let fresh = self.receipt_cache.get(&p).is_some_and(|(old, val)| *old == st && val.is_some());
                if !fresh {
                    changed = true;
                    let val = files::read_json(&p).ok();
                    self.receipt_cache.insert(p, (st, val));
                }
            }
        }
        let before = self.receipt_cache.len();
        self.receipt_cache.retain(|k, _| seen.contains(k));
        if self.receipt_cache.len() != before {
            changed = true;
        }
        if changed || !self.receipts_primed {
            self.receipts = self.receipt_cache.values().filter_map(|(st, v)| v.as_ref().map(|val| (st.mtime_ms, val.clone()))).collect();
        }
        let first = !std::mem::replace(&mut self.receipts_primed, true);
        !first && changed
    }

    fn load_usage(&mut self) {
        let path = self.root.join("state").join("gemini-web").join("usage.json");
        let st = files::stamp(&path);
        if st == self.usage.0 {
            return;
        }
        match files::read_json(&path) {
            JsonRead::Ok(v) => self.usage = (st, web_usage_windows(&v)),
            JsonRead::Corrupt => {}
            JsonRead::Missing => self.usage = (None, Vec::new()),
        }
    }

    pub fn scan(&mut self, now: i64, probe: &dyn ProcessProbe) -> GeminiScan {
        let receipts_changed = self.load_receipts(now);
        self.load_usage();
        self.load_web_account();
        let active = self.root.join("state").join("gemini-web").join("active");
        let jobs_root = self.root.join("work").join("gemini-web-jobs");
        let jobs_dir_st = files::stamp(&jobs_root);
        let need_dir = self.jobs_dir_stamp != Some(jobs_dir_st)
            || now - self.jobs_dir_scan_at >= DIR_SWEEP_MS
            || now < self.jobs_dir_scan_at;
        if need_dir {
            self.jobs_dir_stamp = Some(jobs_dir_st);
            self.jobs_dir_scan_at = now;
            self.jobs_dirs = files::recent_dirs(&jobs_root, now - RECENT_MS).into_iter().map(|(d, _)| d).collect();
        }
        let mut seen = std::collections::HashSet::with_capacity(self.jobs_dirs.len());
        let mut parsed = Vec::new();
        for dir in self.jobs_dirs.clone() {
            seen.insert(dir.clone());
            // Settled finished jobs do not mutate again; skip re-statting their job.json every 3s.
            if let Some((_, Some(j), task, true)) = self.jobs.get(&dir) {
                parsed.push((j.clone(), task.clone()));
                continue;
            }
            let job_path = dir.join("job.json");
            let st = files::stamp(&job_path);
            let cached = self.jobs.get(&dir).filter(|(s, _, _, _)| *s == st).map(|(_, j, t, _)| (j.clone(), t.clone()));
            let (job, task) = match cached {
                Some(x) => x,
                None => {
                    let job = match files::read_json(&job_path) {
                        JsonRead::Ok(v) => parse_job(&v, st.map(|s| s.mtime_ms).unwrap_or(now)),
                        JsonRead::Corrupt => self.jobs.get(&dir).and_then(|(_, j, _, _)| j.clone()),
                        JsonRead::Missing => None,
                    };
                    let task = self.jobs.get(&dir).and_then(|(_, _, t, _)| t.clone()).or_else(|| first_line(&dir.join("prompt.txt")));
                    let settled = job.as_ref().is_some_and(|j| j.outcome.is_some());
                    self.jobs.insert(dir.clone(), (st, job.clone(), task.clone(), settled));
                    (job, task)
                }
            };
            if let Some(j) = job {
                parsed.push((j, task));
            }
        }
        self.jobs.retain(|k, _| seen.contains(k));

        let mut dispatches = Vec::new();
        for (j, task) in &parsed {
            let live = if j.outcome.is_some() {
                Some(Liveness::Dead)
            } else {
                let active_path = active.join(format!("{}.json", j.id));
                let unchecked = || quiet_unknown(files::mtime_ms(&active_path), j.file_ms, now);
                match files::read_json(&active_path) {
                    JsonRead::Ok(a) => {
                        let pid = a["pid"].as_u64().map(|p| p as u32).into_iter().collect::<Vec<_>>();
                        let started = a["startedAt"].as_i64().or(Some(j.started_ms));
                        // VSM #20: PID Unknown must still expire via quiet_unknown, never run forever.
                        Some(if pid.is_empty() {
                            unchecked()
                        } else {
                            match run_liveness(probe, &pid, started) {
                                Liveness::Unknown => unchecked(),
                                other => other,
                            }
                        })
                    }
                    JsonRead::Corrupt => Some(unchecked()),
                    JsonRead::Missing => None,
                }
            };
            let (state, ended, reason) = classify_job(j, live, now);
            dispatches.push(job_dispatch(j, state, ended, reason, task.clone()));
        }
        let jobs: Vec<WebJob> = parsed.into_iter().map(|(j, _)| j).collect();
        let mut web = self.usage.1.clone();
        let read_at = web.iter().filter_map(|w| w.observed_at).max();
        web.extend(web_window(&jobs, now, read_at));
        let web_account = match &self.prefs.1 {
            Some(WebAccount::SignedIn(k, l)) => Some((k.clone(), l.clone())),
            _ => None,
        };
        GeminiScan {
            dispatches,
            agy_stops: agy_stops(&self.receipts, now),
            web,
            receipts_changed,
            web_account,
            web_account_state: self.prefs.1.clone(),
        }
    }
}

#[cfg(test)]
mod login_tests {
    use super::*;
    use crate::files::testdir::TempDir;

    #[test]
    fn a_run_log_says_who_signed_in_or_that_nobody_did() {
        let warned_then_in = "W1126 rpcs_plugin_auth.go:110] cannot get the signed-in user: error getting token source: You are not logged into Antigravity\nI1126 server_oauth.go:221] applyAuthResult: email=A@Example.com, authMethod=consumer\nI1126 server_oauth.go:226] OAuth: authenticated successfully as A@Example.com\n";
        let Some(AgyLogin::SignedIn { key, label }) = agy_login_from_log(warned_then_in, true) else { panic!("signed in") };
        assert_eq!(key, format!("agy:{}", short_hash("a@example.com")), "case does not make another account");
        assert_eq!(label, mask_email("A@Example.com"), "masked");
        let out = "I1126 printmode.go:410] Print mode: not authenticated, trying silent auth\nsilent auth failed\nW1126 x] error getting token source: You are not logged into Antigravity.\nE1126 printmode.go:483] Print mode: auth timed out\n";
        assert_eq!(agy_login_from_log(out, true), Some(AgyLogin::SignedOut));
        // The warning alone (a healthy run stalled before its sign-in line) is not a sign-out.
        let warned = "W1126 x] error getting token source: You are not logged into Antigravity\n";
        assert_eq!(agy_login_from_log(warned, true), None);
        // Still running: the sign-in line may come in a moment.
        assert_eq!(agy_login_from_log(out, false), None);
        assert_eq!(agy_login_from_log("nothing about logins", true), None);
        assert_eq!(agy_login_from_log("authenticated successfully as nobody", true), None);
    }

    #[test]
    fn the_newest_log_that_names_a_login_wins() {
        let d = TempDir::new("agy-login-watch");
        let log = |n: &str, t: &str| d.write(&format!(".gemini/antigravity-cli/log/{n}"), t);
        log("cli-20261126_135519.log", "OAuth: authenticated successfully as old@x.com\n");
        log("cli.log", "OAuth: authenticated successfully as other@x.com\n");
        let mut w = AgyLoginWatch::new(d.path());
        let now = crate::time::now_ms();
        let Some(AgyLogin::SignedIn { key: old, .. }) = w.poll(now) else { panic!() };
        // A newer run that has not reached its login line yet (still being written) leaves the
        // older answer in place.
        log("cli-20261126_141859.log", "I1126 starting\n");
        let Some(AgyLogin::SignedIn { key, .. }) = w.poll(now) else { panic!() };
        assert_eq!(key, old);
        log("cli-20261126_141859.log", "I1126 starting\nOAuth: authenticated successfully as new@x.com\n");
        let Some(AgyLogin::SignedIn { key, .. }) = w.poll(now) else { panic!() };
        assert_ne!(key, old);
        // No log folder: nothing to say.
        assert_eq!(AgyLoginWatch::new(&d.path().join("nowhere")).poll(now), None);
    }

    #[test]
    fn the_lane_chromes_account_comes_from_preferences() {
        let v = serde_json::json!({"account_info": [{"gaia": "1153", "email": "someone@gmail.com"}]});
        let (key, label) = web_account(&v).unwrap();
        assert_eq!(key, format!("web:{}", short_hash("1153")));
        assert!(!label.contains("someone@"), "masked: {label}");
        assert_eq!(web_account(&serde_json::json!({"account_info": []})), None);
        assert_eq!(web_account(&serde_json::json!({})), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use crate::probe::{FakeProbe, Proc};
    use serde_json::json;

    const NOW: i64 = 1_800_000_000_000;

    #[test]
    fn resets_in_parsing() {
        assert_eq!(resets_in_ms("quota reached. Resets in 137h49m23s."), Some(137 * 3_600_000 + 49 * 60_000 + 23_000));
        assert_eq!(resets_in_ms("Resets in 2d3h"), Some(2 * 86_400_000 + 3 * 3_600_000));
        assert_eq!(resets_in_ms("Resets in soon"), None);
        assert_eq!(resets_in_ms("nothing"), None);
    }

    #[test]
    fn agy_quota_window_until_reset_and_newest_receipt_wins() {
        let stop = json!({"model": "gemini-4-argon-high", "stderr_tail": "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 10h0m0s."});
        let ws = agy_stops(&[(NOW - 3_600_000, stop.clone())], NOW);
        assert_eq!(ws.len(), 1);
        assert_eq!(ws[0].0, NOW - 3_600_000, "carries the receipt time");
        assert!(ws[0].1.reached);
        assert!(ws[0].1.label.starts_with("막힘 · "));
        assert_eq!(ws[0].1.resets_at, Some(NOW - 3_600_000 + 36_000_000));
        // Reset passed: nothing shown.
        assert!(agy_stops(&[(NOW - 11 * 3_600_000, stop.clone())], NOW).is_empty());
        // A later run of the same model got through: nothing shown.
        let ok = json!({"model": "gemini-4-argon-high", "stderr_tail": "", "verdict": "OK"});
        assert!(agy_stops(&[(NOW - 3_600_000, stop), (NOW - 60_000, ok)], NOW).is_empty());
    }

    #[test]
    fn web_usage_file_parsing() {
        let v = json!({"version": 1, "observedMs": NOW, "plan": "PRO",
            "fiveHour": {"used": 12, "resetsAt": NOW + 3_600_000, "resetText": "오후 11:04에 초기화"},
            "weekly": {"used": 100, "resetsAt": null, "resetText": "10월 29일 오후 3:04에 초기화"}});
        let ws = web_usage_windows(&v);
        assert_eq!(ws.len(), 2);
        assert_eq!((ws[0].label.as_str(), ws[0].used_percent, ws[0].resets_at, ws[0].observed_at), ("웹 5시간", 12.0, Some(NOW + 3_600_000), Some(NOW)));
        assert!(ws[1].reached);
        assert!(ws[1].reset_text.as_deref().unwrap().contains("10월 29일"), "text kept when no time was worked out");
        assert!(web_usage_windows(&json!({"fiveHour": {"used": 5}})).is_empty(), "no read time, nothing shown");
    }

    fn job(outcome: Option<&str>, started: i64) -> WebJob {
        WebJob { id: format!("j{started}"), started_ms: started, finished_ms: outcome.map(|_| started + 1_000), outcome: outcome.map(str::to_string), model_label: Some("Argon 보통".into()), requested_model: Some("argon".into()), mode: Some("chat".into()), quota: None, limit_note: None, file_ms: started + 1_000, session_id: None, cwd: None }
    }

    #[test]
    fn job_without_a_pid_is_alive_only_while_its_files_change() {
        assert_eq!(quiet_unknown(Some(NOW - 60_000), NOW - 3_600_000, NOW), Liveness::Unknown);
        assert_eq!(quiet_unknown(None, NOW - 60_000, NOW), Liveness::Unknown);
        assert_eq!(quiet_unknown(Some(NOW - UNKNOWN_QUIET_MS - 1), NOW - 3_600_000, NOW), Liveness::Dead);
        let j = job(None, NOW - 3_600_000);
        assert_eq!(classify_job(&j, Some(quiet_unknown(Some(NOW - 2 * 3_600_000), j.file_ms, NOW)), NOW).0, DispatchState::Lost);
    }

    #[test]
    fn web_job_states_never_claim_running_without_a_live_pid() {
        let j = job(None, NOW - 60_000);
        assert_eq!(classify_job(&j, Some(Liveness::Alive), NOW).0, DispatchState::Running);
        assert_eq!(classify_job(&j, Some(Liveness::Dead), NOW).0, DispatchState::Lost);
        assert_eq!(classify_job(&j, None, NOW).0, DispatchState::Lost);
        let fresh = WebJob { file_ms: NOW - 2_000, ..job(None, NOW - 2_000) };
        assert_eq!(classify_job(&fresh, None, NOW).0, DispatchState::Running, "pid file not written yet");
        assert_eq!(classify_job(&fresh, Some(Liveness::Dead), NOW).0, DispatchState::Lost, "pid file there, process gone");
        assert_eq!(classify_job(&job(Some("completed"), NOW), None, NOW).0, DispatchState::Done);
        assert_eq!(classify_job(&job(Some("quota_exhausted"), NOW), None, NOW).0, DispatchState::QuotaStopped);
        let (st, _, why) = classify_job(&job(Some("send_ambiguous"), NOW), None, NOW);
        assert_eq!(st, DispatchState::Failed);
        assert!(why.unwrap().contains("다시 보내지 않음"));
        // Outcome written but no finishedAt (early failures): still terminal.
        let early = WebJob { finished_ms: None, ..job(Some("login_required"), NOW) };
        assert_eq!(classify_job(&early, Some(Liveness::Alive), NOW).0, DispatchState::Failed);
    }

    #[test]
    fn web_quota_window_clears_after_a_later_success_or_a_day() {
        let mut stop = job(Some("quota_exhausted"), NOW - 3_600_000);
        stop.quota = Some("한도에 도달했어요. 오전 3시에 재설정".into());
        let w = web_window(std::slice::from_ref(&stop), NOW, None).unwrap();
        assert!(w.reached);
        assert!(w.reset_text.unwrap().contains("재설정"));
        assert!(web_window(&[stop.clone(), job(Some("completed"), NOW - 60_000)], NOW, None).is_none());
        assert!(web_window(std::slice::from_ref(&stop), NOW + WEB_QUOTA_MAX_MS * 2, None).is_none());
        // The usage page read after the stop says it better.
        assert!(web_window(std::slice::from_ref(&stop), NOW, Some(NOW - 1_000)).is_none());
        assert!(web_window(std::slice::from_ref(&stop), NOW, Some(NOW - 7_200_000)).is_some(), "an older read does not hide it");
    }

    #[test]
    fn reader_end_to_end() {
        let d = TempDir::new("gemini");
        let now = crate::time::now_ms();
        let iso = |ms: i64| crate::time::tests_support::iso(ms);
        d.write("work/gemini-web-jobs/a/job.json", &json!({"id": "a", "mode": "chat", "requested": {"model": "argon"}, "startedAt": iso(now - 30_000), "modelLabel": "Argon 보통", "sessionId": "sess-g", "cwd": "C:/w"}).to_string());
        d.write("work/gemini-web-jobs/a/prompt.txt", "검수 기준을 보고 답하라\n본문");
        d.write("state/gemini-web/active/a.json", &json!({"pid": 77, "startedAt": now - 30_000}).to_string());
        d.write("work/gemini-worker/receipts/gw-1.json", &json!({"model": "gemini-4-argon-high", "stderr_tail": "Individual quota reached. Resets in 100h0m0s."}).to_string());
        let mut r = GeminiReader::new(d.path().to_path_buf());
        let alive = FakeProbe::default().with(77, Proc::Alive { created_ms: now - 31_000 });
        let s = r.scan(now, &alive);
        assert_eq!(s.dispatches.len(), 1);
        assert_eq!(s.dispatches[0].state, DispatchState::Running);
        assert_eq!(s.dispatches[0].dest.label, "Gemini Argon 보통 · 웹");
        assert_eq!(s.dispatches[0].task.as_deref(), Some("검수 기준을 보고 답하라"));
        assert_eq!((s.dispatches[0].from_lead.as_deref(), s.dispatches[0].origin_cwd.as_deref()), (Some("sess-g"), Some("C:/w")), "the asking session is on the record");
        assert_eq!(s.agy_stops.len(), 1);
        assert!(!s.receipts_changed, "the first look is not a change");
        assert!(s.web.is_empty());
        // The ask process was killed: no outcome, pid gone → lost, not running.
        let s = r.scan(now, &FakeProbe::default());
        assert_eq!(s.dispatches[0].state, DispatchState::Lost);
        assert!(!s.receipts_changed);
        // A new receipt (Antigravity was used) and a fresh usage read show up on the next scan.
        d.write("work/gemini-worker/receipts/gw-2.json", &json!({"model": "gemini-4-argon-medium", "verdict": "COMPLETE"}).to_string());
        d.write("state/gemini-web/usage.json", &json!({"observedMs": now, "fiveHour": {"used": 3, "resetsAt": now + 60_000}}).to_string());
        let s = r.scan(now, &FakeProbe::default());
        assert!(s.receipts_changed);
        assert_eq!(s.web.len(), 1);
        assert_eq!(s.web[0].label, "웹 5시간");
    }
}
