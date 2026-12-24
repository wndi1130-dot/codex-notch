//! Codex sessions from rollout files `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`.
//!
//! Rollouts carry no PID, so liveness is judged from the records themselves: a task that
//! started and wrote nothing for a long time is shown as silent, never as still working.
//! A rollout with a parent thread is a subtask: it becomes a dispatch from its parent.

use crate::files::{self, JsonlTail};
use crate::state::*;
use crate::text::{looks_like_quota, short};
use crate::time::{epoch_to_ms, parse_iso_ms};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};

/// Sessions with no record for this long are not shown.
pub const VISIBLE_MS: i64 = 45 * 60_000;
/// A task with no record for this long while "started" is reported as silent.
pub const SILENT_MS: i64 = 20 * 60_000;
const FIRST_WINDOW: u64 = 1024 * 1024;
const DIR_RESCAN_MS: i64 = 5_000;
/// Day folders searched for rollouts still being written.
const DAY_FOLDERS: usize = 7;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Meta {
    pub id: String,
    pub cwd: Option<String>,
    pub parent: Option<String>,
    pub started_ms: i64,
    /// Written by `codex exec` (`originator: "codex_exec"`): a non-interactive worker run that a
    /// harness record (codex-worker operation, consult) already shows as delegated work. It is not
    /// a session (2026-11-14: 91 of 93 rollouts were these, drawn as 「빌드」 sessions working
    /// for hours, and still working for 20 minutes after their op was cancelled).
    pub exec: bool,
}

pub fn parse_meta(v: &Value) -> Option<Meta> {
    if v["type"] != "session_meta" {
        return None;
    }
    let p = &v["payload"];
    let id = p["id"].as_str().or(p["session_id"].as_str())?.to_string();
    let parent = p["parent_thread_id"]
        .as_str()
        .or(p["source"]["subagent"]["thread_spawn"]["parent_thread_id"].as_str())
        .map(str::to_string);
    let started_ms = v["timestamp"].as_str().and_then(parse_iso_ms).or(p["timestamp"].as_str().and_then(parse_iso_ms)).unwrap_or(0);
    let exec = p["originator"].as_str() == Some("codex_exec");
    Some(Meta { id, cwd: p["cwd"].as_str().map(str::to_string), parent, started_ms, exec })
}

#[derive(Debug, Clone, PartialEq)]
pub struct RateRead {
    pub at_ms: i64,
    pub windows: Vec<UsageWindow>,
}

/// Window label from its length: ≤1 day is the short window, ≥1 week the weekly one.
pub fn window_label(minutes: Option<f64>, slot: &str) -> String {
    match minutes {
        Some(m) if m >= 7.0 * 24.0 * 60.0 => "주간".into(),
        Some(m) if m <= 24.0 * 60.0 && (m - 300.0).abs() < 1.0 => "5시간".into(),
        Some(m) if m <= 24.0 * 60.0 => format!("{}시간", (m / 60.0).round() as i64),
        _ if slot == "secondary" => "주간".into(),
        _ => "5시간".into(),
    }
}

/// Parses one rate bucket as written in rollouts (`used_percent`, `window_minutes`, `resets_at`)
/// or by the app server (`usedPercent`, `windowDurationMins`, `resetsAt`).
pub fn bucket_windows(bucket: &Value, record_ms: i64) -> Vec<UsageWindow> {
    let reached = bucket["rateLimitReachedType"].is_string() || bucket["rate_limit_reached_type"].is_string();
    let mut out = Vec::new();
    for slot in ["primary", "secondary"] {
        let w = &bucket[slot];
        let used = w["used_percent"].as_f64().or(w["usedPercent"].as_f64());
        let Some(used) = used else { continue };
        let minutes = w["window_minutes"].as_f64().or(w["windowDurationMins"].as_f64());
        let resets_at = w["resets_at"]
            .as_f64()
            .or(w["resetsAt"].as_f64())
            .and_then(epoch_to_ms)
            .or_else(|| w["resets_in_seconds"].as_f64().map(|s| record_ms + (s * 1000.0) as i64));
        out.push(UsageWindow {
            label: window_label(minutes, slot),
            used_percent: used.clamp(0.0, 100.0) as f32,
            resets_at,
            reset_text: None,
            reached: reached && used >= 99.5,
            observed_at: None,
        });
    }
    out
}

#[derive(Debug, Clone, Default)]
pub struct Rollout {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub task_open: bool,
    pub activity: Option<Activity>,
    pub steps: VecDeque<Step>,
    pub stop: Option<StopReason>,
    pub last_record_ms: i64,
    pub last_task_end_ms: Option<i64>,
    /// When the open task started: the screen's clock for this stretch of work.
    pub task_started_ms: Option<i64>,
    pub rate: Option<RateRead>,
}

fn call_activity(name: &str, at: i64) -> Activity {
    let (kind, label) = match name {
        "shell" | "exec_command" | "shell_command" | "local_shell" => (ActivityKind::Test, "명령 실행 중".to_string()),
        "apply_patch" => (ActivityKind::Edit, "파일 고치는 중".into()),
        "update_plan" => (ActivityKind::Think, "계획 정리 중".into()),
        "web_search" | "web.run" => (ActivityKind::Search, "웹에서 찾는 중".into()),
        n if n.contains("agent") || n.contains("spawn") => (ActivityKind::Delegate, "하위 작업에 맡기는 중".into()),
        n => (ActivityKind::Think, format!("{} 쓰는 중", short(n, 16))),
    };
    Activity { kind, label, started_at: at }
}

impl Rollout {
    pub fn apply(&mut self, v: &Value) {
        let at = v["timestamp"].as_str().and_then(parse_iso_ms).unwrap_or(self.last_record_ms);
        self.last_record_ms = self.last_record_ms.max(at);
        let p = &v["payload"];
        let ptype = p["type"].as_str().unwrap_or("");
        match v["type"].as_str() {
            Some("turn_context") => {
                self.model = p["model"].as_str().map(crate::text::pretty_model).or(self.model.take());
                self.effort = p["effort"].as_str().map(str::to_string).or(self.effort.take());
            }
            Some("event_msg") => match ptype {
                "task_started" => {
                    self.task_open = true;
                    self.task_started_ms = Some(at);
                    self.stop = None;
                    self.activity = Some(Activity { kind: ActivityKind::Think, label: "생각 중".into(), started_at: at });
                }
                "task_complete" => {
                    self.task_open = false;
                    self.activity = None;
                    self.last_task_end_ms = Some(at);
                }
                "turn_aborted" => {
                    self.task_open = false;
                    self.activity = None;
                    self.last_task_end_ms = Some(at);
                    let reason = p["reason"].as_str().unwrap_or("");
                    // The user pressing stop is not a failure.
                    if !reason.contains("interrupt") {
                        self.stop = Some(StopReason::Error { detail: Some(short(reason, 40)).filter(|s| !s.is_empty()) });
                    }
                }
                "error" | "stream_error" => {
                    let msg = p["message"].as_str().unwrap_or("");
                    if looks_like_quota(msg) {
                        self.task_open = false;
                        self.activity = None;
                        self.stop = Some(StopReason::Quota { resets_at: None, detail: Some(short(msg, 60)) });
                    } else if ptype == "error" {
                        self.task_open = false;
                        self.activity = None;
                        self.stop = Some(StopReason::Error { detail: Some(short(msg, 40)) });
                    }
                }
                "token_count" => {
                    let rl = &p["rate_limits"];
                    if rl.is_object() {
                        let windows = bucket_windows(rl, at);
                        if !windows.is_empty() {
                            self.rate = Some(RateRead { at_ms: at, windows });
                        }
                    }
                }
                "agent_reasoning" if self.task_open => {
                    self.activity = Some(Activity { kind: ActivityKind::Think, label: "생각 중".into(), started_at: at });
                }
                _ => {}
            },
            Some("response_item") => {
                if matches!(ptype, "function_call" | "custom_tool_call" | "local_shell_call") {
                    let name = p["name"].as_str().unwrap_or(if ptype == "local_shell_call" { "local_shell" } else { "" });
                    let act = call_activity(name, at);
                    self.steps.push_back(Step { kind: act.kind, label: act.label.clone(), at });
                    while self.steps.len() > 6 {
                        self.steps.pop_front();
                    }
                    if self.task_open {
                        self.activity = Some(act);
                    }
                }
            }
            _ => {}
        }
    }

    /// State as of `now`.
    pub fn verdict(&self, now: i64) -> (LeadState, Option<StopReason>) {
        if let Some(stop) = &self.stop {
            return (LeadState::Stopped, Some(stop.clone()));
        }
        if self.task_open {
            if now - self.last_record_ms > SILENT_MS {
                return (LeadState::Stopped, Some(StopReason::Silent { since: self.last_record_ms }));
            }
            return (LeadState::Working, None);
        }
        (LeadState::Idle, None)
    }
}

struct Track {
    meta: Option<Meta>,
    tail: JsonlTail,
    r: Rollout,
}

pub struct CodexReader {
    home: PathBuf,
    index: JsonlTail,
    titles: HashMap<String, String>,
    tracks: HashMap<PathBuf, Track>,
    last_dir_scan: i64,
    files: Vec<PathBuf>,
}

pub struct CodexScan {
    pub leads: Vec<Lead>,
    pub dispatches: Vec<Dispatch>,
    /// Newest rate-limit reading found in any rollout.
    pub rate: Option<RateRead>,
}

/// Newest day folders (`YYYY/MM/DD`), at most `days`, newest first.
fn day_dirs(root: &Path, days: usize) -> Vec<PathBuf> {
    let list = |p: &Path| -> Vec<PathBuf> {
        let mut v: Vec<PathBuf> = std::fs::read_dir(p).map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect()).unwrap_or_default();
        v.sort();
        v.reverse();
        v
    };
    let mut out = Vec::new();
    for y in list(root) {
        for m in list(&y) {
            for d in list(&m) {
                out.push(d);
                if out.len() >= days {
                    return out;
                }
            }
        }
    }
    out
}

impl CodexReader {
    pub fn new(home: PathBuf) -> Self {
        let index = JsonlTail::new(home.join(".codex/session_index.jsonl"), None);
        Self { home, index, titles: HashMap::new(), tracks: HashMap::new(), last_dir_scan: 0, files: Vec::new() }
    }

    pub fn title_of(&self, id: &str) -> Option<String> {
        self.titles.get(id).cloned()
    }

    fn refresh_titles(&mut self) {
        let chunk = self.index.poll();
        if chunk.reset || chunk.missing {
            self.titles.clear();
        }
        for record in chunk.lines {
            if let (Some(id), Some(name)) = (record["id"].as_str(), record["thread_name"].as_str()) {
                if name.trim().is_empty() {
                    self.titles.remove(id);
                } else {
                    self.titles.insert(id.into(), short(&name.replace(['\n','\r'], " "), 60));
                }
            }
        }
    }

    /// True when at least one non-exec Codex session currently has an open task (only then do we
    /// need to query whether `codex.exe` is running to detect crash-vanished sessions).
    pub fn has_open_task(&self) -> bool {
        self.tracks.values().any(|t| !t.meta.as_ref().is_some_and(|m| m.exec) && t.r.task_open)
    }

    fn rescan(&mut self, now: i64) {
        let root = self.home.join(".codex").join("sessions");
        let mut files = Vec::new();
        // A rollout stays in the folder of the day it was created, also when the thread is resumed
        // days later; only its modification time says it is still in use.
        for d in day_dirs(&root, DAY_FOLDERS) {
            if let Ok(rd) = std::fs::read_dir(&d) {
                for e in rd.flatten() {
                    let p = e.path();
                    // The listing's own time: no file is opened just to skip it.
                    if p.extension().map(|x| x == "jsonl").unwrap_or(false) && files::entry_stamp(&e).map(|s| now - s.mtime_ms <= VISIBLE_MS).unwrap_or(false) {
                        files.push(p);
                    }
                }
            }
        }
        self.files = files;
        self.last_dir_scan = now;
    }

    /// `codex_alive`: whether any Codex program is running. Rollouts carry no PID, so with no
    /// Codex left at all an open task cannot still be working, whatever its last record says.
    pub fn scan(&mut self, now: i64, codex_alive: Option<bool>) -> CodexScan {
        let judge = |r: &Rollout| match r.verdict(now) {
            (LeadState::Working, _) if codex_alive == Some(false) => (LeadState::Stopped, Some(StopReason::Vanished)),
            v => v,
        };
        if now - self.last_dir_scan >= DIR_RESCAN_MS || now < self.last_dir_scan {
            self.rescan(now);
            self.refresh_titles();
        }
        let files = self.files.clone();
        for p in &files {
            let t = self.tracks.entry(p.clone()).or_insert_with(|| Track { meta: None, tail: JsonlTail::new(p.clone(), Some(FIRST_WINDOW)), r: Rollout::default() });
            if t.meta.is_none() {
                t.meta = files::read_first_line(p, 256 * 1024).and_then(|l| serde_json::from_str::<Value>(&l).ok()).and_then(|v| parse_meta(&v));
                // A worker run is never drawn: only its rate-limit readings are wanted, so its
                // thousands of other lines are not parsed (2026-11-15 CPU check).
                if t.meta.as_ref().is_some_and(|m| m.exec) {
                    t.tail.only_lines_with(b"\"rate_limits\"");
                }
            }
            let chunk = t.tail.poll();
            if chunk.reset {
                t.r = Rollout::default();
                t.meta = None;
            }
            for line in &chunk.lines {
                t.r.apply(line);
            }
        }
        self.tracks.retain(|p, _| files.contains(p));

        let mut out = CodexScan { leads: Vec::new(), dispatches: Vec::new(), rate: None };
        let sessions: HashMap<_,_> = self.tracks.values().filter_map(|t| t.meta.as_ref())
            .map(|m| (m.id.as_str(),m)).collect();
        for t in self.tracks.values() {
            if let Some(rate) = &t.r.rate {
                if out.rate.as_ref().map(|r| rate.at_ms > r.at_ms).unwrap_or(true) {
                    out.rate = Some(rate.clone());
                }
            }
            let Some(meta) = &t.meta else { continue };
            if t.r.last_record_ms > 0 && now - t.r.last_record_ms > VISIBLE_MS {
                continue;
            }
            // Its rate-limit reading above still counts; the run itself is not a session.
            if meta.exec {
                continue;
            }
            let (state, stop) = judge(&t.r);
            if meta.parent.is_none() {
                out.leads.push(Lead {
                    id: meta.id.clone(),
                    vendor: Vendor::Openai,
                    title: self.title_of(&meta.id).or_else(|| meta.cwd.as_deref().map(crate::text::basename)).unwrap_or_else(|| "Codex 세션".into()),
                    model: t.r.model.clone(),
                    cwd: meta.cwd.clone(),
                    started_at: meta.started_ms,
                    updated_at: t.r.last_record_ms,
                    state,
                    stop,
                    activity: if state == LeadState::Working { t.r.activity.clone() } else { None },
                    steps: t.r.steps.iter().cloned().collect(),
                    account: None,
                    busy_since: if state == LeadState::Working { t.r.task_started_ms.map(|s| s.min(now)) } else { None },
                });
            }
        }
        for t in self.tracks.values() {
            let Some(meta) = &t.meta else { continue };
            // Nested subtasks belong under the visible root. Never turn an exec worker
            // or a malformed parent cycle into a displayed user session.
            if meta.exec { continue; }
            let Some(parent) = owner_of(meta.id.as_str(), &sessions) else { continue };
            let (state, stop) = judge(&t.r);
            let (dstate, reason) = match (state, &stop) {
                (LeadState::Working, _) => (DispatchState::Running, None),
                (_, Some(StopReason::Vanished)) => (DispatchState::Lost, Some("Codex 가 끝 기록 없이 꺼짐".to_string())),
                (_, Some(StopReason::Quota { .. })) => (DispatchState::QuotaStopped, Some("한도 소진으로 멈춤".to_string())),
                (_, Some(StopReason::Silent { .. })) => (DispatchState::Lost, Some("기록이 오래 멈춤".to_string())),
                (_, Some(StopReason::Error { detail })) => (DispatchState::Failed, detail.clone()),
                _ => (DispatchState::Done, None),
            };
            let ended = if dstate.is_terminal() { t.r.last_task_end_ms.or(Some(t.r.last_record_ms)) } else { None };
            out.dispatches.push(Dispatch {
                id: format!("codex-sub:{}", meta.id),
                from_lead: Some(parent.to_string()),
                origin_cwd: meta.cwd.clone(),
                lane: Lane::Subagent,
                dest: Destination { key: "sub:codex".into(), label: "Codex 하위 작업".into(), lane: Lane::Subagent, vendor: Some(Vendor::Openai), provider: None },
                model: t.r.model.clone(),
                effort: t.r.effort.clone(),
                task: Some("하위 작업".into()),
                state: dstate,
                started_at: meta.started_ms,
                ended_at: ended,
                reason,
                rerouted_from: None,
                from_hint: None,
                tokens: None,
            });
        }
        out
    }
}

fn owner_of<'a>(id: &str, sessions: &HashMap<&str,&'a Meta>) -> Option<&'a str> {
    let mut current = sessions.get(id)?.parent.as_deref()?;
    // No valid ancestry can visit more entries than there are distinct sessions.
    for _ in 0..sessions.len() {
        let Some(m) = sessions.get(current) else { return Some(current) };
        if m.exec { return None; }
        let Some(next) = m.parent.as_deref() else { return Some(current) };
        current = next;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use serde_json::json;

    fn ev(at: &str, ptype: &str, extra: Value) -> Value {
        let mut payload = json!({"type": ptype});
        if let (Some(p), Some(e)) = (payload.as_object_mut(), extra.as_object()) {
            for (k, v) in e {
                p.insert(k.clone(), v.clone());
            }
        }
        json!({"timestamp": at, "type": "event_msg", "payload": payload})
    }

    const T0: &str = "2027-01-15T08:00:00Z";

    #[test]
    fn task_lifecycle_and_rate_limits() {
        let mut r = Rollout::default();
        r.apply(&ev(T0, "task_started", json!({})));
        let t0 = parse_iso_ms(T0).unwrap();
        assert_eq!(r.verdict(t0 + 1_000).0, LeadState::Working);
        r.apply(&ev(T0, "token_count", json!({"rate_limits": {"primary": {"used_percent": 34.0, "window_minutes": 300, "resets_at": 1_800_000_000}, "secondary": {"used_percent": 88.0, "window_minutes": 10080}}})));
        let rate = r.rate.clone().unwrap();
        assert_eq!(rate.windows[0].label, "5시간");
        assert_eq!(rate.windows[1].label, "주간");
        assert_eq!(rate.windows[0].resets_at, Some(1_800_000_000_000));
        r.apply(&ev(T0, "task_complete", json!({})));
        assert_eq!(r.verdict(t0 + 1_000).0, LeadState::Idle);
    }

    #[test]
    fn usage_limit_error_is_a_quota_stop() {
        let mut r = Rollout::default();
        r.apply(&ev(T0, "task_started", json!({})));
        r.apply(&ev(T0, "error", json!({"message": "You've hit your usage limit. Try again in 2 days."})));
        let (state, stop) = r.verdict(parse_iso_ms(T0).unwrap());
        assert_eq!(state, LeadState::Stopped);
        assert!(matches!(stop, Some(StopReason::Quota { .. })));
        // A new task clears the stop.
        r.apply(&ev(T0, "task_started", json!({})));
        assert_eq!(r.verdict(parse_iso_ms(T0).unwrap()).0, LeadState::Working);
    }

    #[test]
    fn silent_task_is_not_working() {
        let mut r = Rollout::default();
        r.apply(&ev(T0, "task_started", json!({})));
        let (state, stop) = r.verdict(parse_iso_ms(T0).unwrap() + SILENT_MS + 1);
        assert_eq!(state, LeadState::Stopped);
        assert!(matches!(stop, Some(StopReason::Silent { .. })));
    }

    #[test]
    fn user_interrupt_is_idle_not_error() {
        let mut r = Rollout::default();
        r.apply(&ev(T0, "task_started", json!({})));
        r.apply(&ev(T0, "turn_aborted", json!({"reason": "interrupted"})));
        assert_eq!(r.verdict(parse_iso_ms(T0).unwrap()).0, LeadState::Idle);
    }

    #[test]
    fn app_server_bucket_shape() {
        let b = json!({"limitId": "codex", "primary": {"usedPercent": 98.0, "windowDurationMins": 10080, "resetsAt": 1_789_805_566}, "rateLimitReachedType": "weekly"});
        let w = bucket_windows(&b, 0);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].label, "주간");
        assert!(!w[0].reached);
        let full = json!({"primary": {"usedPercent": 100.0, "windowDurationMins": 300}, "rateLimitReachedType": "primary"});
        assert!(bucket_windows(&full, 0)[0].reached);
    }

    #[test]
    fn titles_use_the_exact_index_key_and_last_rename() {
        let d = crate::files::testdir::TempDir::new("codex-thread-title");
        d.write(".codex/session_index.jsonl", "{\"id\":\"alpha\",\"thread_name\":\"one\"}\n{\"id\":\"alpha\",\"thread_name\":\"새 이름\"}\n");
        let mut reader = CodexReader::new(d.path().to_path_buf());
        reader.refresh_titles();
        assert_eq!(reader.title_of("alpha").as_deref(), Some("새 이름"));
        assert_eq!(reader.title_of("al"), None);
    }

    #[test]
    fn reader_finds_lead_and_subtask() {
        let d = TempDir::new("codex");
        let now = crate::time::now_ms();
        let iso = |ms: i64| -> String {
            // Seconds precision is enough here.
            let s = ms / 1000;
            let days = s.div_euclid(86_400);
            let rem = s.rem_euclid(86_400);
            let z = days + 719_468;
            let era = z.div_euclid(146_097);
            let doe = z - era * 146_097;
            let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
            let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
            let mp = (5 * doy + 2) / 153;
            let dd = doy - (153 * mp + 2) / 5 + 1;
            let mm = if mp < 10 { mp + 3 } else { mp - 9 };
            let yy = yoe + era * 400 + if mm <= 2 { 1 } else { 0 };
            format!("{yy:04}-{mm:02}-{dd:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
        };
        let t = iso(now - 5_000);
        let parent = [
            json!({"timestamp": t, "type": "session_meta", "payload": {"id": "p-1", "cwd": "C:\\work\\codex-notch"}}),
            json!({"timestamp": t, "type": "turn_context", "payload": {"model": "gpt-6.1-sol", "effort": "high"}}),
            ev(&t, "task_started", json!({})),
            json!({"timestamp": t, "type": "response_item", "payload": {"type": "function_call", "name": "apply_patch"}}),
        ];
        let child = [
            json!({"timestamp": t, "type": "session_meta", "payload": {"id": "c-1", "cwd": "C:\\work\\codex-notch", "source": {"subagent": {"thread_spawn": {"parent_thread_id": "p-1"}}}}}),
            ev(&t, "task_started", json!({})),
            ev(&t, "task_complete", json!({})),
        ];
        let body = |lines: &[Value]| lines.iter().map(|l| l.to_string() + "\n").collect::<String>();
        d.write(".codex/sessions/2099/01/02/rollout-a.jsonl", &body(&parent));
        d.write(".codex/sessions/2099/01/02/rollout-b.jsonl", &body(&child));
        let mut r = CodexReader::new(d.path().to_path_buf());
        let s = r.scan(now, None);
        assert_eq!(s.leads.len(), 1);
        assert_eq!(s.leads[0].title, "codex-notch");
        assert_eq!(s.leads[0].model.as_deref(), Some("GPT-6.1 Sol"));
        assert_eq!(s.leads[0].activity.as_ref().unwrap().label, "파일 고치는 중");
        assert_eq!(s.dispatches.len(), 1);
        assert_eq!(s.dispatches[0].from_lead.as_deref(), Some("p-1"));
        assert_eq!(s.dispatches[0].state, DispatchState::Done);
        assert_eq!(s.leads[0].state, LeadState::Working);
        // Codex closed or killed: the open task is no longer working.
        let mut r = CodexReader::new(d.path().to_path_buf());
        let s = r.scan(now, Some(false));
        assert_eq!(s.leads[0].state, LeadState::Stopped);
        assert_eq!(s.leads[0].stop, Some(StopReason::Vanished));
        assert_eq!(s.leads[0].busy_since, None);
        let mut r = CodexReader::new(d.path().to_path_buf());
        assert_eq!(r.scan(now, None).leads[0].busy_since, Some(now - 5_000).map(|ms| ms / 1000 * 1000));

        // A `codex exec` worker run (codex-worker, consult) with an open task and its subtask: not a
        // session and not a session's subtask, but its rate-limit reading still counts. The rollout
        // sits in an older day folder, as a resumed thread's does.
        let worker = [
            json!({"timestamp": t, "type": "session_meta", "payload": {"id": "w-1", "cwd": "D:\\GAME\\빌드", "originator": "codex_exec", "source": "exec"}}),
            ev(&t, "task_started", json!({})),
            ev(&t, "token_count", json!({"rate_limits": {"primary": {"used_percent": 12.0, "window_minutes": 300}}})),
        ];
        let worker_child = [
            json!({"timestamp": t, "type": "session_meta", "payload": {"id": "w-2", "originator": "codex_exec", "source": {"subagent": {"thread_spawn": {"parent_thread_id": "w-1"}}}}}),
            ev(&t, "task_started", json!({})),
        ];
        d.write(".codex/sessions/2098/12/27/rollout-w.jsonl", &body(&worker));
        d.write(".codex/sessions/2098/12/27/rollout-w2.jsonl", &body(&worker_child));
        for day in ["2099/01/01", "2098/12/31", "2098/12/30", "2098/12/29", "2098/12/28"] {
            d.write(&format!(".codex/sessions/{day}/.keep"), "");
        }
        let mut r = CodexReader::new(d.path().to_path_buf());
        let s = r.scan(now, None);
        assert_eq!(s.leads.iter().map(|l| l.id.as_str()).collect::<Vec<_>>(), vec!["p-1"]);
        assert_eq!(s.dispatches.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(), vec!["codex-sub:c-1"]);
        assert!(s.rate.is_some(), "the worker's rate reading is still used");
        let leaf=child[0].to_string().replace("c-1","c-2").replace("p-1","c-1");
        d.write(".codex/sessions/2099/01/02/rollout-leaf.jsonl", &(leaf+"\n"+&body(&child[1..])));
        let mut nested = CodexReader::new(d.path().to_path_buf());
        let nested = nested.scan(now, Some(true));
        assert_eq!(nested.dispatches.len(), 2);
        assert!(nested.dispatches.iter().all(|j| j.from_lead.as_deref()==Some("p-1")));
    }
}
