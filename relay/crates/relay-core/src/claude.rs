//! Claude Code sessions.
//!
//! `~/.claude/sessions/<pid>.json` names the session, its working folder, the desktop app's
//! status (busy / waiting / idle) and the exact process start time, so a reused PID is caught.
//! The transcript `~/.claude/projects/<folder>/<session>.jsonl` says what it is doing, which
//! subagents it dispatched, and whether a usage limit stopped it.

use crate::files::{self, JsonRead, JsonlTail, Stamp};
use crate::probe::{same_process, Liveness, ProcessProbe};
use crate::state::*;
use crate::text::{basename, looks_like_quota, pretty_model, reset_epoch_after_bar, short};
use crate::time::{filetime_to_ms, parse_iso_ms};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};

/// A crashed session (process gone, file left behind) stays visible this long.
pub const VANISHED_VISIBLE_MS: i64 = 10 * 60_000;
/// Finished subagents stay on the map this long.
pub const DONE_VISIBLE_MS: i64 = 10 * 60_000;
const FIRST_WINDOW: u64 = 768 * 1024;
const PROC_TOLERANCE_MS: i64 = 3_000;
/// The prompt line can be stamped a little before the status turns busy.
const TURN_SLACK_MS: i64 = 5_000;

#[derive(Debug, Clone, PartialEq)]
pub struct SessionInfo {
    pub pid: u32,
    pub session_id: String,
    pub cwd: String,
    pub started_ms: i64,
    pub proc_start_ms: Option<i64>,
    pub name: Option<String>,
    pub status: Option<String>,
    pub updated_ms: i64,
    /// When `status` last changed (`statusUpdatedAt`): for a busy session, when this turn began.
    pub status_since: Option<i64>,
    /// The desktop app's own id for the session (`local_…`), which some workers record instead.
    pub host_id: Option<String>,
}

pub fn parse_session(v: &Value) -> Option<SessionInfo> {
    let pid = v["pid"].as_u64()? as u32;
    let session_id = v["sessionId"].as_str()?.to_string();
    let cwd = v["cwd"].as_str().unwrap_or("").to_string();
    let started_ms = v["startedAt"].as_i64().unwrap_or(0);
    let proc_start_ms = v["procStart"].as_str().and_then(|s| s.parse::<u64>().ok()).map(filetime_to_ms);
    let updated_ms = v["updatedAt"].as_i64().or(v["statusUpdatedAt"].as_i64()).unwrap_or(started_ms);
    Some(SessionInfo {
        pid,
        session_id,
        cwd,
        started_ms,
        proc_start_ms,
        name: v["name"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        status: v["status"].as_str().map(str::to_string),
        updated_ms,
        status_since: v["statusUpdatedAt"].as_i64().filter(|&t| t > 0),
        host_id: v["hostSessionId"].as_str().filter(|s| !s.is_empty()).map(str::to_string),
    })
}

/// Claude Code's project folder name: every character that is not an ASCII letter or digit
/// becomes '-' (so `C:\Users\me\바탕 화면` → `C--Users-me------`).
pub fn project_dir_name(cwd: &str) -> String {
    cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

#[derive(Debug, Clone, PartialEq)]
pub struct AgentCall {
    pub id: String,
    pub agent_type: String,
    pub description: Option<String>,
    pub model: Option<String>,
    pub started_ms: i64,
    pub ended_ms: Option<i64>,
    pub failed: bool,
}

#[derive(Debug, Clone, Default)]
pub struct Transcript {
    pub model: Option<String>,
    pub activity: Option<Activity>,
    pub steps: VecDeque<Step>,
    pub agents: Vec<AgentCall>,
    /// (when, reset time, text) of the newest usage-limit error not followed by a normal reply.
    pub quota: Option<(i64, Option<i64>, String)>,
    pub last_record_ms: i64,
    /// Shell calls that ran `claude-worker`, waiting for their output: (tool_use id, when).
    cw_pending: Vec<(String, i64)>,
    /// claude-worker job ids printed by a shell call of this session that ran `claude-worker`:
    /// (job id, when the call was made, when its output came back).
    pub cw_launches: Vec<(String, i64, i64)>,
}

/// A shell line that can create a claude-worker job: it names claude-worker and its `run` or
/// `fork` command. Merely looking at claude-worker's folders (`ls …\claude-worker\jobs`) does not.
pub fn creates_cw_job(cmd: &str) -> bool {
    cmd.contains("claude-worker") && cmd.split(|c: char| c.is_whitespace() || matches!(c, ';' | '|' | '&' | '(' | ')' | '"' | '\'' | '`')).any(|w| w == "run" || w == "fork")
}

/// Job ids of claude-worker (`cw-YYYYMMDD-HHMM-xxxx`) found in a text, in order, without repeats.
pub fn cw_job_ids(text: &str) -> Vec<String> {
    let b = text.as_bytes();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i + 21 <= b.len() {
        let w = &b[i..i + 21];
        let digits = |r: std::ops::Range<usize>| w[r].iter().all(u8::is_ascii_digit);
        let ok = w.starts_with(b"cw-") && digits(3..11) && w[11] == b'-' && digits(12..16) && w[16] == b'-' && w[17..21].iter().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase());
        // Not part of a longer token on either side.
        let edge_ok = (i == 0 || !b[i - 1].is_ascii_alphanumeric()) && b.get(i + 21).is_none_or(|c| !c.is_ascii_alphanumeric());
        if ok && edge_ok {
            let id = String::from_utf8_lossy(w).into_owned();
            if !out.contains(&id) {
                out.push(id);
            }
            i += 21;
        } else {
            i += 1;
        }
    }
    out
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join(" "),
        _ => String::new(),
    }
}

/// The program a shell line runs, for "<program> 실행 중". Setup pieces (`cd`, `export`,
/// `VAR=value`) are skipped and a quoted path counts as one word, so
/// `R="C:/바탕 화면/x"; cd "$R" && cargo test` gives "cargo".
pub fn program_of(cmd: &str) -> String {
    let first_word = |seg: &str| -> Option<String> {
        let seg = seg.trim();
        let word = if let Some(rest) = seg.strip_prefix('"') {
            rest.split('"').next().unwrap_or("").to_string()
        } else if let Some(rest) = seg.strip_prefix('\'') {
            rest.split('\'').next().unwrap_or("").to_string()
        } else {
            seg.split_whitespace().next().unwrap_or("").to_string()
        };
        let name = basename(&word);
        let name = name.strip_suffix(".exe").unwrap_or(&name).to_string();
        (!name.is_empty() && !name.starts_with('$')).then_some(name)
    };
    for seg in cmd.split([';', '&', '|', '\n']) {
        let s = seg.trim();
        if s.is_empty() {
            continue;
        }
        let head = s.split_whitespace().next().unwrap_or("");
        let assignment = head.contains('=') && !head.starts_with('-') && head.split('=').next().map(|k| k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')).unwrap_or(false);
        if assignment || matches!(head, "cd" | "export" | "set" | "pushd" | "popd" | "true" | "echo" | "sleep" | "then" | "do" | "fi" | "done") {
            continue;
        }
        if let Some(p) = first_word(s) {
            return p;
        }
    }
    String::new()
}

fn tool_activity(name: &str, input: &Value, at: i64) -> Activity {
    let file = || input["file_path"].as_str().or(input["notebook_path"].as_str()).map(basename).unwrap_or_else(|| "파일".into());
    let (kind, label) = match name {
        "Read" => (ActivityKind::Read, format!("{} 읽는 중", file())),
        "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => (ActivityKind::Edit, format!("{} 고치는 중", file())),
        "Grep" => (ActivityKind::Search, format!("'{}' 찾는 중", short(input["pattern"].as_str().unwrap_or(""), 18))),
        "Glob" | "ToolSearch" => (ActivityKind::Search, "파일 찾는 중".into()),
        "WebSearch" | "WebFetch" => (ActivityKind::Search, "웹에서 찾는 중".into()),
        "Bash" | "PowerShell" => {
            // Only the program name: a command line can carry paths or values nobody needs on screen.
            let prog = program_of(input["command"].as_str().unwrap_or(""));
            (ActivityKind::Test, if prog.is_empty() { "명령 실행 중".into() } else { format!("{} 실행 중", short(&prog, 16)) })
        }
        "Agent" | "Task" => (ActivityKind::Delegate, format!("{}에 맡기는 중", input["subagent_type"].as_str().unwrap_or("하위 에이전트"))),
        "Skill" => (ActivityKind::Think, format!("{} 스킬 읽는 중", short(input["skill"].as_str().unwrap_or(""), 16))),
        "AskUserQuestion" => (ActivityKind::Wait, "질문하고 기다리는 중".into()),
        n if n.starts_with("mcp__") => (ActivityKind::Search, format!("{} 도구 쓰는 중", short(n.split("__").nth(1).unwrap_or("MCP"), 14))),
        n => (ActivityKind::Think, format!("{} 쓰는 중", short(n, 16))),
    };
    Activity { kind, label, started_at: at }
}

impl Transcript {
    pub fn apply(&mut self, v: &Value) {
        if v["isSidechain"].as_bool() == Some(true) {
            return;
        }
        let at = v["timestamp"].as_str().and_then(parse_iso_ms).unwrap_or(self.last_record_ms);
        self.last_record_ms = self.last_record_ms.max(at);
        let msg = &v["message"];
        match v["type"].as_str() {
            Some("assistant") => {
                let text = text_of(&msg["content"]);
                let api_error = v["isApiErrorMessage"].as_bool() == Some(true) || v.get("error").map(|e| !e.is_null()).unwrap_or(false);
                if api_error {
                    if looks_like_quota(&text) {
                        self.quota = Some((at, reset_epoch_after_bar(&text), short(text.split('|').next().unwrap_or(""), 60)));
                        self.activity = None;
                    }
                    return;
                }
                if let Some(m) = msg["model"].as_str().filter(|m| !m.starts_with('<')) {
                    self.model = Some(pretty_model(m));
                }
                // A normal reply after a limit error means the session got going again.
                if self.quota.as_ref().map(|q| at > q.0).unwrap_or(false) {
                    self.quota = None;
                }
                let mut used_tool = false;
                if let Some(blocks) = msg["content"].as_array() {
                    for b in blocks.iter().filter(|b| b["type"] == "tool_use") {
                        used_tool = true;
                        let name = b["name"].as_str().unwrap_or("");
                        let input = &b["input"];
                        let act = tool_activity(name, input, at);
                        self.steps.push_back(Step { kind: act.kind, label: act.label.clone(), at });
                        while self.steps.len() > 6 {
                            self.steps.pop_front();
                        }
                        self.activity = Some(act);
                        if matches!(name, "Bash" | "PowerShell") && input["command"].as_str().is_some_and(creates_cw_job) {
                            if let Some(id) = b["id"].as_str() {
                                self.cw_pending.push((id.to_string(), at));
                                if self.cw_pending.len() > 32 {
                                    self.cw_pending.remove(0);
                                }
                            }
                        }
                        if name == "Agent" || name == "Task" {
                            if let Some(id) = b["id"].as_str() {
                                self.agents.push(AgentCall {
                                    id: id.to_string(),
                                    agent_type: input["subagent_type"].as_str().unwrap_or("general-purpose").to_string(),
                                    description: input["description"].as_str().map(|d| short(d, 40)),
                                    model: input["model"].as_str().map(pretty_model),
                                    started_ms: at,
                                    ended_ms: None,
                                    failed: false,
                                });
                                if self.agents.len() > 40 {
                                    self.agents.remove(0);
                                }
                            }
                        }
                    }
                }
                if !used_tool && msg["stop_reason"].as_str() == Some("end_turn") {
                    self.activity = None;
                }
            }
            Some("user") => {
                if let Some(blocks) = msg["content"].as_array() {
                    for b in blocks.iter().filter(|b| b["type"] == "tool_result") {
                        if let Some(id) = b["tool_use_id"].as_str() {
                            if let Some(call) = self.agents.iter_mut().find(|c| c.id == id && c.ended_ms.is_none()) {
                                call.ended_ms = Some(at);
                                call.failed = b["is_error"].as_bool() == Some(true);
                            }
                            if let Some(pos) = self.cw_pending.iter().position(|(p, _)| p == id) {
                                let (_, asked) = self.cw_pending.remove(pos);
                                for job in cw_job_ids(&text_of(&b["content"])) {
                                    if !self.cw_launches.iter().any(|(j, a, _)| *j == job && *a == asked) {
                                        self.cw_launches.push((job, asked, at));
                                    }
                                }
                                while self.cw_launches.len() > 200 {
                                    self.cw_launches.remove(0);
                                }
                            }
                        }
                    }
                    let is_prompt = blocks.iter().any(|b| b["type"] == "text");
                    if is_prompt {
                        self.activity = Some(Activity { kind: ActivityKind::Think, label: "생각 중".into(), started_at: at });
                    }
                } else if msg["content"].is_string() {
                    self.activity = Some(Activity { kind: ActivityKind::Think, label: "생각 중".into(), started_at: at });
                }
            }
            _ => {}
        }
    }
}

struct Track {
    info: SessionInfo,
    file_stamp: Option<Stamp>,
    transcript_path: Option<PathBuf>,
    tail: Option<JsonlTail>,
    t: Transcript,
    looked_up_at: i64,
    /// The part of the transcript before the tail's first window was searched for claude-worker
    /// launches (once; the tail sees everything after).
    backfilled: bool,
}

pub struct ClaudeReader {
    /// `<config>/sessions` and `<config>/projects`: `~/.claude/…` for the main login, the
    /// account folder itself (`CLAUDE_CONFIG_DIR`) for a claude-worker account.
    sessions_dir: PathBuf,
    projects_dir: PathBuf,
    /// The claude-worker account these sessions run on; None for the main login.
    account: Option<String>,
    tracks: HashMap<String, Track>,
    /// Session files already parsed, by path: re-read only when size or time changes.
    parsed: HashMap<PathBuf, (Stamp, SessionInfo)>,
}

/// A claude-worker job id printed by a shell call of a session that ran `claude-worker`.
#[derive(Debug, Clone, PartialEq)]
pub struct CwLaunch {
    pub job: String,
    pub session: String,
    /// When the call was made and when its output came back.
    pub asked_at: i64,
    pub answered_at: i64,
}

/// Lines worth parsing when searching a transcript for claude-worker launches.
fn mentions_worker(line: &[u8]) -> bool {
    let has = |pat: &[u8]| line.windows(pat.len()).any(|w| w == pat);
    has(b"claude-worker") || has(b"cw-2")
}

/// claude-worker launches in the first `upto` bytes of a transcript. Only lines that mention
/// claude-worker are parsed, so a large transcript costs one read.
pub fn scan_cw_launches(path: &Path, upto: u64) -> Vec<(String, i64, i64)> {
    use std::io::{BufRead, Read};
    let Ok(f) = std::fs::File::open(path) else { return Vec::new() };
    let mut r = std::io::BufReader::new(f.take(upto));
    let mut t = Transcript::default();
    let mut line = Vec::new();
    loop {
        line.clear();
        match r.read_until(b'\n', &mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if mentions_worker(&line) {
            if let Ok(v) = serde_json::from_slice::<Value>(line.trim_ascii()) {
                t.apply(&v);
            }
        }
    }
    t.cw_launches
}

pub struct ClaudeScan {
    pub leads: Vec<Lead>,
    pub dispatches: Vec<Dispatch>,
    pub problems: Vec<String>,
    /// Process id → session id of every session whose process is alive: a worker started from a
    /// session's shell has that process among its ancestors.
    pub owners: HashMap<u32, String>,
    /// Desktop app id (`local_…`) → session id, for every session file read.
    pub hosts: HashMap<String, String>,
    /// claude-worker jobs these sessions started, as far as their transcripts show.
    pub launches: Vec<CwLaunch>,
}

impl ClaudeReader {
    /// The main login: `~/.claude`.
    pub fn new(home: PathBuf) -> Self {
        let claude = home.join(".claude");
        Self::with_dirs(claude.join("sessions"), claude.join("projects"), None)
    }

    /// A claude-worker account: its `CLAUDE_CONFIG_DIR` holds `sessions` and `projects` directly.
    pub fn for_config_dir(dir: &Path, account: &str) -> Self {
        Self::with_dirs(dir.join("sessions"), dir.join("projects"), Some(account.to_string()))
    }

    fn with_dirs(sessions_dir: PathBuf, projects_dir: PathBuf, account: Option<String>) -> Self {
        Self { sessions_dir, projects_dir, account, tracks: HashMap::new(), parsed: HashMap::new() }
    }

    fn find_transcript(&self, info: &SessionInfo) -> Option<PathBuf> {
        let projects = &self.projects_dir;
        let direct = projects.join(project_dir_name(&info.cwd)).join(format!("{}.jsonl", info.session_id));
        if direct.exists() {
            return Some(direct);
        }
        let name = format!("{}.jsonl", info.session_id);
        std::fs::read_dir(projects).ok()?.flatten().map(|e| e.path().join(&name)).find(|p| p.exists())
    }

    /// Searches the start of every transcript not searched yet for claude-worker launches; the
    /// tail opened each one near its end, so a launch from before Relay started is not seen
    /// otherwise. Each transcript is read once; call only while a worker job has no known sender.
    pub fn backfill_cw_launches(&mut self) {
        for t in self.tracks.values_mut() {
            if t.backfilled {
                continue;
            }
            let Some(path) = t.transcript_path.clone() else { continue };
            t.backfilled = true;
            let upto = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            for (job, asked, answered) in scan_cw_launches(&path, upto) {
                if !t.t.cw_launches.iter().any(|(j, a, _)| *j == job && *a == asked) {
                    t.t.cw_launches.push((job, asked, answered));
                }
            }
        }
    }

    pub fn scan(&mut self, now: i64, probe: &dyn ProcessProbe) -> ClaudeScan {
        let mut out = ClaudeScan { leads: Vec::new(), dispatches: Vec::new(), problems: Vec::new(), owners: HashMap::new(), hosts: HashMap::new(), launches: Vec::new() };
        let dir = self.sessions_dir.clone();
        let entries = match std::fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(_) => return out, // Claude Code not installed or never run: nothing to show.
        };
        let mut seen = Vec::new();
        let mut seen_files = Vec::new();
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().map(|x| x != "json").unwrap_or(true) {
                continue;
            }
            let stamp = files::entry_stamp(&e);
            seen_files.push(p.clone());
            let cached = match (stamp, self.parsed.get(&p)) {
                (Some(s), Some((old, info))) if s == *old => Some(info.clone()),
                _ => None,
            };
            let info = match cached {
                Some(info) => Some(info),
                None => match files::read_json(&p) {
                    JsonRead::Ok(v) => {
                        let info = parse_session(&v);
                        if let (Some(s), Some(i)) = (stamp, &info) {
                            self.parsed.insert(p.clone(), (s, i.clone()));
                        }
                        info
                    }
                    // Half-written right now: keep what we knew about it, read again next time.
                    JsonRead::Corrupt => self.parsed.get(&p).map(|(_, i)| i.clone()),
                    JsonRead::Missing => None,
                },
            };
            let Some(info) = info else { continue };
            seen.push(info.session_id.clone());
            let track = self.tracks.entry(info.session_id.clone()).or_insert_with(|| Track {
                info: info.clone(),
                file_stamp: None,
                transcript_path: None,
                tail: None,
                t: Transcript::default(),
                looked_up_at: 0,
                backfilled: false,
            });
            track.info = info;
            track.file_stamp = stamp;
        }
        self.tracks.retain(|sid, _| seen.contains(sid));
        self.parsed.retain(|p, _| seen_files.contains(p));

        let sids: Vec<String> = self.tracks.keys().cloned().collect();
        for sid in sids {
            // Transcript lookup (retry at most once a minute when it does not exist yet).
            let needs_lookup = {
                let t = &self.tracks[&sid];
                t.transcript_path.is_none() && (now - t.looked_up_at > 60_000 || now < t.looked_up_at)
            };
            if needs_lookup {
                let found = self.find_transcript(&self.tracks[&sid].info);
                let t = self.tracks.get_mut(&sid).unwrap();
                t.looked_up_at = now;
                if let Some(p) = found {
                    t.tail = Some(JsonlTail::new(p.clone(), Some(FIRST_WINDOW)));
                    t.transcript_path = Some(p);
                }
            }
            let t = self.tracks.get_mut(&sid).unwrap();
            if let Some(tail) = t.tail.as_mut() {
                let chunk = tail.poll();
                if chunk.reset {
                    t.t = Transcript::default();
                    t.backfilled = false;
                }
                for line in &chunk.lines {
                    t.t.apply(line);
                }
                if chunk.missing {
                    t.tail = None;
                    t.transcript_path = None;
                    t.t = Transcript::default();
                    t.backfilled = false;
                }
            }
            out.launches.extend(t.t.cw_launches.iter().map(|(job, asked, answered)| CwLaunch { job: job.clone(), session: t.info.session_id.clone(), asked_at: *asked, answered_at: *answered }));
            let live = match t.info.proc_start_ms {
                Some(created) => same_process(probe, t.info.pid, created, PROC_TOLERANCE_MS),
                None => crate::probe::run_liveness(probe, &[t.info.pid], Some(t.info.started_ms)),
            };
            if live == Liveness::Alive {
                out.owners.insert(t.info.pid, t.info.session_id.clone());
            }
            if let Some(h) = &t.info.host_id {
                out.hosts.insert(h.clone(), t.info.session_id.clone());
            }
            if let Some((mut lead, subs)) = build(&t.info, &t.t, live, now) {
                lead.account = self.account.clone();
                out.leads.push(lead);
                out.dispatches.extend(subs);
            }
        }
        out
    }
}

/// Lead and its subagent dispatches from one session, or None when it should not be shown.
pub fn build(info: &SessionInfo, t: &Transcript, live: Liveness, now: i64) -> Option<(Lead, Vec<Dispatch>)> {
    let updated = info.updated_ms.max(t.last_record_ms);
    let dead = live == Liveness::Dead;
    if dead && now - updated > VANISHED_VISIBLE_MS {
        return None;
    }
    let mut state = match info.status.as_deref() {
        Some("busy") => LeadState::Working,
        Some("waiting") => LeadState::NeedsInput,
        _ => LeadState::Idle,
    };
    let mut stop = None;
    if let Some((_, resets_at, detail)) = &t.quota {
        state = LeadState::Stopped;
        stop = Some(StopReason::Quota { resets_at: *resets_at, detail: Some(detail.clone()) });
    }
    if dead {
        state = LeadState::Stopped;
        if stop.is_none() {
            stop = Some(StopReason::Vanished);
        }
    }
    let title = info.name.clone().unwrap_or_else(|| if info.cwd.is_empty() { "Claude 세션".into() } else { basename(&info.cwd) });
    // This turn began when the status turned busy. An activity older than that was the last thing
    // an earlier turn did (the new prompt is often not in the transcript yet): showing it would
    // start the clock hours back, so the turn is "생각 중" from its own start instead.
    // Without `statusUpdatedAt` (older CLI) there is no turn start to send: the screen keeps its
    // own clock as before rather than restarting it at every tool call.
    let busy_since = if state == LeadState::Working { info.status_since.map(|s| s.min(now)) } else { None };
    let activity = match state {
        LeadState::Working => match (&t.activity, busy_since) {
            (Some(a), Some(since)) if a.started_at + TURN_SLACK_MS < since => Some(Activity { kind: ActivityKind::Think, label: "생각 중".into(), started_at: since }),
            (Some(a), _) => Some(a.clone()),
            (None, _) => None,
        },
        LeadState::NeedsInput => Some(Activity { kind: ActivityKind::Wait, label: "응답 필요".into(), started_at: info.updated_ms }),
        _ => None,
    };
    let lead = Lead {
        id: info.session_id.clone(),
        vendor: Vendor::Claude,
        title,
        model: t.model.clone(),
        cwd: Some(info.cwd.clone()).filter(|c| !c.is_empty()),
        started_at: info.started_ms,
        updated_at: updated,
        state,
        stop: stop.clone(),
        activity,
        steps: t.steps.iter().cloned().collect(),
        account: None,
        busy_since,
    };
    let dest = Destination { key: "sub:claude".into(), label: "Claude 하위 에이전트".into(), lane: Lane::Subagent, vendor: Some(Vendor::Claude), provider: None };
    let mut subs = Vec::new();
    for a in &t.agents {
        let (st, ended, reason) = match a.ended_ms {
            Some(e) if a.failed => (DispatchState::Failed, Some(e), Some("하위 에이전트가 오류로 끝남".to_string())),
            Some(e) => (DispatchState::Done, Some(e), None),
            None if matches!(stop, Some(StopReason::Quota { .. })) => (DispatchState::QuotaStopped, t.quota.as_ref().map(|q| q.0), Some("한도 소진으로 멈춤".to_string())),
            None if dead => (DispatchState::Lost, Some(updated), Some("세션이 끝 기록 없이 종료됨".to_string())),
            None => (DispatchState::Running, None, None),
        };
        if st.is_terminal() && now - ended.unwrap_or(now) > DONE_VISIBLE_MS {
            continue;
        }
        subs.push(Dispatch {
            id: format!("{}:{}", info.session_id, a.id),
            from_lead: Some(info.session_id.clone()),
            origin_cwd: lead.cwd.clone(),
            lane: Lane::Subagent,
            dest: dest.clone(),
            model: Some(a.model.clone().unwrap_or_else(|| a.agent_type.clone())),
            effort: None,
            task: a.description.clone().or_else(|| Some(a.agent_type.clone())),
            state: st,
            started_at: a.started_ms,
            ended_at: ended,
            reason,
            rerouted_from: None,
            from_hint: None,
            tokens: None,
        });
    }
    Some((lead, subs))
}

pub fn session_files_dir(home: &Path) -> PathBuf {
    home.join(".claude").join("sessions")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use crate::probe::{FakeProbe, Proc};
    use serde_json::json;

    const NOW: i64 = 1_800_000_000_000;

    fn info(status: &str) -> SessionInfo {
        SessionInfo { pid: 9, session_id: "s1".into(), cwd: "C:\\work\\game".into(), started_ms: NOW - 3_600_000, proc_start_ms: Some(NOW - 3_600_000), name: Some("GAME 리메이크".into()), status: Some(status.into()), updated_ms: NOW - 1_000, status_since: None, host_id: None }
    }

    fn line(kind: &str, at: &str, message: Value) -> Value {
        json!({"type": kind, "timestamp": at, "message": message})
    }

    #[test]
    fn project_folder_names_match_claude() {
        assert_eq!(project_dir_name("C:\\Users\\me\\OneDrive\\바탕 화면"), "C--Users-me-OneDrive------");
    }

    #[test]
    fn tool_use_sets_activity_and_subagent_lifecycle() {
        let mut t = Transcript::default();
        t.apply(&line("assistant", "2027-01-15T08:00:00Z", json!({"model": "claude-opus-5-5", "content": [{"type": "tool_use", "id": "t1", "name": "Edit", "input": {"file_path": "C:\\x\\turret.rs"}}]})));
        assert_eq!(t.activity.as_ref().unwrap().label, "turret.rs 고치는 중");
        assert_eq!(t.model.as_deref(), Some("Opus 5.5"));
        t.apply(&line("assistant", "2027-01-15T08:00:05Z", json!({"content": [{"type": "tool_use", "id": "a1", "name": "Agent", "input": {"subagent_type": "Explore", "description": "설정 파일 찾기"}}]})));
        assert_eq!(t.agents.len(), 1);
        let (lead, subs) = build(&info("busy"), &t, Liveness::Alive, NOW).unwrap();
        assert_eq!(lead.state, LeadState::Working);
        assert_eq!(subs[0].state, DispatchState::Running);
        t.apply(&line("user", "2027-01-15T08:01:00Z", json!({"content": [{"type": "tool_result", "tool_use_id": "a1", "is_error": false}]})));
        let (_, subs) = build(&info("busy"), &t, Liveness::Alive, NOW).unwrap();
        assert_eq!(subs[0].state, DispatchState::Done);
    }

    #[test]
    fn shell_program_names() {
        assert_eq!(program_of("cargo test -p relay-core"), "cargo");
        assert_eq!(program_of("R=\"/c/Users/x/바탕 화면/relay\"; export PATH=\"$HOME/.cargo/bin:$PATH\"; cargo test --manifest-path \"$R/Cargo.toml\""), "cargo");
        assert_eq!(program_of("cd \"/c/x\" && npm run build"), "npm");
        assert_eq!(program_of("\"/c/Program Files/nodejs/node.exe\" a.js"), "node");
        assert_eq!(program_of("\"$HOME/.ai-harness/x.py\" --a"), "x.py");
        assert_eq!(program_of("cd somewhere"), "");
    }

    #[test]
    fn sidechain_lines_do_not_move_the_lead() {
        let mut t = Transcript::default();
        let mut v = line("assistant", "2027-01-15T08:00:00Z", json!({"content": [{"type": "tool_use", "id": "x", "name": "Read", "input": {"file_path": "a.rs"}}]}));
        v["isSidechain"] = json!(true);
        t.apply(&v);
        assert!(t.activity.is_none());
    }

    #[test]
    fn usage_limit_error_stops_the_lead_until_a_normal_reply() {
        let mut t = Transcript::default();
        t.apply(&line("assistant", "2027-01-15T08:00:00Z", json!({"content": [{"type": "tool_use", "id": "a1", "name": "Agent", "input": {"subagent_type": "Plan"}}]})));
        let mut err = line("assistant", "2027-01-15T08:00:10Z", json!({"content": [{"type": "text", "text": "Claude AI usage limit reached|1800003600"}]}));
        err["isApiErrorMessage"] = json!(true);
        t.apply(&err);
        let (lead, subs) = build(&info("idle"), &t, Liveness::Alive, NOW).unwrap();
        assert_eq!(lead.state, LeadState::Stopped);
        assert_eq!(lead.stop, Some(StopReason::Quota { resets_at: Some(1_800_003_600_000), detail: Some("Claude AI usage limit reached".into()) }));
        assert_eq!(subs[0].state, DispatchState::QuotaStopped);
        t.apply(&line("assistant", "2027-01-15T09:00:00Z", json!({"content": [{"type": "text", "text": "다시 시작합니다"}], "stop_reason": "end_turn"})));
        let (lead, _) = build(&info("idle"), &t, Liveness::Alive, NOW).unwrap();
        assert_eq!(lead.state, LeadState::Idle);
        assert!(lead.stop.is_none());
    }

    #[test]
    fn crashed_session_shows_vanished_then_disappears() {
        let mut t = Transcript::default();
        t.apply(&line("assistant", "2027-01-15T08:00:00Z", json!({"content": [{"type": "tool_use", "id": "a1", "name": "Agent", "input": {"subagent_type": "Explore"}}]})));
        let (lead, subs) = build(&info("busy"), &t, Liveness::Dead, NOW).unwrap();
        assert_eq!(lead.state, LeadState::Stopped);
        assert_eq!(lead.stop, Some(StopReason::Vanished));
        assert_eq!(subs[0].state, DispatchState::Lost);
        let mut old = info("busy");
        old.updated_ms = NOW - VANISHED_VISIBLE_MS - 60_000;
        let t2 = Transcript { last_record_ms: old.updated_ms, ..Transcript::default() };
        assert!(build(&old, &t2, Liveness::Dead, NOW).is_none());
    }

    #[test]
    fn new_turn_clock_starts_at_the_turn_not_at_the_last_turns_tool() {
        // The previous turn's last tool call was three hours ago; the status turned busy a minute
        // ago and the new prompt is not in the transcript yet (2026-11-14: 「몇 시간째 일하는 중」).
        let mut t = Transcript::default();
        t.apply(&line("assistant", "2027-01-15T05:00:00Z", json!({"content": [{"type": "tool_use", "id": "t1", "name": "Read", "input": {"file_path": "a.rs"}}]})));
        let old = parse_iso_ms("2027-01-15T05:00:00Z").unwrap();
        let now = old + 3 * 3_600_000;
        let busy = SessionInfo { status_since: Some(now - 60_000), ..info("busy") };
        let (lead, _) = build(&busy, &t, Liveness::Alive, now).unwrap();
        assert_eq!(lead.state, LeadState::Working);
        assert_eq!(lead.busy_since, Some(now - 60_000));
        let a = lead.activity.unwrap();
        assert_eq!((a.label.as_str(), a.started_at), ("생각 중", now - 60_000));
        // A tool call of this turn is shown as is, and the clock still counts from the turn.
        t.apply(&line("assistant", "2027-01-15T07:59:30Z", json!({"content": [{"type": "tool_use", "id": "t2", "name": "Edit", "input": {"file_path": "b.rs"}}]})));
        let (lead, _) = build(&busy, &t, Liveness::Alive, now).unwrap();
        assert_eq!(lead.activity.unwrap().label, "b.rs 고치는 중");
        assert_eq!(lead.busy_since, Some(now - 60_000));
        // Not working: no clock.
        assert_eq!(build(&SessionInfo { status_since: Some(now - 60_000), ..info("idle") }, &t, Liveness::Alive, now).unwrap().0.busy_since, None);
        // Older CLI with no statusUpdatedAt: no turn start is sent (the screen keeps its own clock),
        // and the activity is shown as recorded.
        let (lead, _) = build(&info("busy"), &t, Liveness::Alive, now).unwrap();
        assert_eq!(lead.busy_since, None);
        assert_eq!(lead.activity.unwrap().label, "b.rs 고치는 중");
    }

    #[test]
    fn waiting_status_needs_input() {
        let (lead, _) = build(&info("waiting"), &Transcript::default(), Liveness::Alive, NOW).unwrap();
        assert_eq!(lead.state, LeadState::NeedsInput);
        assert_eq!(lead.activity.unwrap().kind, ActivityKind::Wait);
    }

    #[test]
    fn worker_job_ids_are_picked_out_of_text() {
        assert_eq!(cw_job_ids("ok cw-20261103-1337-37b8\ncw-20261103-1337-43e9, cw-20261103-1337-37b8"), vec!["cw-20261103-1337-37b8", "cw-20261103-1337-43e9"]);
        // Wrong shape, upper-case hex, or glued to a longer token: not a job id.
        assert!(cw_job_ids("cw-2026110-1337-37b8 cw-20261103-1337-37B8 xcw-20261103-1337-37b8 cw-20261103-1337-37b8f").is_empty());
    }

    #[test]
    fn worker_launch_is_taken_from_the_claude_worker_call_only() {
        let mut t = Transcript::default();
        let call = |id: &str, at: &str, cmd: &str| line("assistant", at, json!({"content": [{"type": "tool_use", "id": id, "name": "Bash", "input": {"command": cmd}}]}));
        let answer = |id: &str, at: &str, text: &str| line("user", at, json!({"content": [{"type": "tool_result", "tool_use_id": id, "content": text}]}));
        t.apply(&call("b1", "2027-01-15T08:00:00Z", "CW=/c/x/claude-worker.exe; $CW run --mode work --json"));
        t.apply(&answer("b1", "2027-01-15T08:00:04Z", "{\"job\":\"cw-20270115-0800-ab12\"}"));
        // Looking at claude-worker's folders prints job ids but starts nothing (2026-11-03: a
        // session listing `jobs` the second a job was made looked like a second sender).
        t.apply(&call("b2", "2027-01-15T08:01:00Z", "S=/c/x/state/claude-worker; ls -lat $S/jobs | head"));
        t.apply(&answer("b2", "2027-01-15T08:01:01Z", "cw-20270115-0801-cd34"));
        // Array-shaped results count too.
        t.apply(&call("b3", "2027-01-15T08:02:00Z", "claude-worker run --name x"));
        t.apply(&line("user", "2027-01-15T08:02:03Z", json!({"content": [{"type": "tool_result", "tool_use_id": "b3", "content": [{"type": "text", "text": "started cw-20270115-0802-ef56"}]}]})));
        let at = |s: &str| parse_iso_ms(s).unwrap();
        assert_eq!(
            t.cw_launches,
            vec![
                ("cw-20270115-0800-ab12".to_string(), at("2027-01-15T08:00:00Z"), at("2027-01-15T08:00:04Z")),
                ("cw-20270115-0802-ef56".to_string(), at("2027-01-15T08:02:00Z"), at("2027-01-15T08:02:03Z")),
            ]
        );
    }

    #[test]
    fn worker_account_folder_layout_and_launch_backfill() {
        let d = TempDir::new("claude-cw");
        let now = crate::time::now_ms();
        let ft = |ms: i64| ((ms + 11_644_473_600_000) as u64 * 10_000).to_string();
        // A worker account keeps sessions and transcripts in its own folder, not under `.claude`.
        let cwd = "C:\\VOC";
        d.write("acct/sessions/7.json", &json!({"pid": 7, "sessionId": "w-1", "cwd": cwd, "startedAt": now - 60_000, "procStart": ft(now - 60_000), "name": "voc-2024-2026-d9", "status": "busy", "updatedAt": now - 60_000}).to_string());
        d.write(&format!("acct/projects/{}/w-1.jsonl", project_dir_name(cwd)), &(json!({"type": "assistant", "timestamp": "2099-01-01T00:00:00Z", "message": {"content": [{"type": "tool_use", "id": "t", "name": "Grep", "input": {"pattern": "VOC"}}]}}).to_string() + "\n"));
        let alive = FakeProbe::default().with(7, Proc::Alive { created_ms: now - 60_000 }).with(9, Proc::Alive { created_ms: now - 60_000 });
        let mut w = ClaudeReader::for_config_dir(&d.path().join("acct"), "worker2");
        let s = w.scan(now, &alive);
        assert_eq!(s.leads.len(), 1);
        assert_eq!(s.leads[0].account.as_deref(), Some("worker2"));
        assert_eq!(s.leads[0].activity.as_ref().unwrap().label, "'VOC' 찾는 중");
        // The main reader does not see the worker's sessions, and its own leads carry no account.
        let main_cwd = "C:\\scratch";
        d.write(".claude/sessions/9.json", &json!({"pid": 9, "sessionId": "m-1", "cwd": main_cwd, "startedAt": now - 60_000, "procStart": ft(now - 60_000), "status": "busy", "updatedAt": now}).to_string());
        // The launch sits far before the end of a long transcript, outside the first window.
        let path = format!(".claude/projects/{}/m-1.jsonl", project_dir_name(main_cwd));
        let launch = json!({"type": "assistant", "timestamp": "2027-01-15T08:00:00Z", "message": {"content": [{"type": "tool_use", "id": "b1", "name": "Bash", "input": {"command": "claude-worker run --json"}}]}}).to_string()
            + "\n"
            + &json!({"type": "user", "timestamp": "2027-01-15T08:00:04Z", "message": {"content": [{"type": "tool_result", "tool_use_id": "b1", "content": "cw-20270115-0800-ab12"}]}}).to_string()
            + "\n";
        let filler = json!({"type": "assistant", "timestamp": "2027-01-15T08:10:00Z", "message": {"content": [{"type": "text", "text": "x".repeat(4000)}]}}).to_string() + "\n";
        d.write(&path, &(launch + &filler.repeat((FIRST_WINDOW as usize / filler.len()) + 10)));
        let mut m = ClaudeReader::new(d.path().to_path_buf());
        let s = m.scan(now, &alive);
        assert_eq!(s.leads.iter().map(|l| l.id.as_str()).collect::<Vec<_>>(), vec!["m-1"]);
        assert!(s.leads[0].account.is_none());
        assert!(s.launches.is_empty(), "the tail starts near the end and misses the launch");
        m.backfill_cw_launches();
        let s = m.scan(now, &alive);
        assert_eq!(s.launches.len(), 1);
        assert_eq!((s.launches[0].job.as_str(), s.launches[0].session.as_str()), ("cw-20270115-0800-ab12", "m-1"));
        // Searched once only: a second call adds nothing.
        m.backfill_cw_launches();
        assert_eq!(m.scan(now, &alive).launches.len(), 1);
    }

    #[test]
    fn reader_end_to_end_with_reused_pid() {
        let d = TempDir::new("claude");
        let now = crate::time::now_ms();
        let ft = |ms: i64| ((ms + 11_644_473_600_000) as u64 * 10_000).to_string();
        let cwd = "C:\\work\\relay";
        d.write(".claude/sessions/9.json", &json!({"pid": 9, "sessionId": "s-1", "cwd": cwd, "startedAt": now - 60_000, "procStart": ft(now - 60_000), "name": "Relay", "status": "busy", "updatedAt": now - 1_000, "hostSessionId": "local_ca02"}).to_string());
        d.write(&format!(".claude/projects/{}/s-1.jsonl", project_dir_name(cwd)), &(json!({"type": "assistant", "timestamp": "2099-01-01T00:00:00Z", "message": {"content": [{"type": "tool_use", "id": "t", "name": "Read", "input": {"file_path": "main.rs"}}]}}).to_string() + "\n"));
        let mut r = ClaudeReader::new(d.path().to_path_buf());
        let alive = FakeProbe::default().with(9, Proc::Alive { created_ms: now - 60_000 });
        let s = r.scan(now, &alive);
        assert_eq!(s.leads.len(), 1);
        assert_eq!(s.leads[0].state, LeadState::Working);
        assert_eq!(s.leads[0].activity.as_ref().unwrap().label, "main.rs 읽는 중");
        // A worker that recorded the desktop app's id finds the session through it (2026-10-30).
        assert_eq!(s.hosts.get("local_ca02").map(String::as_str), Some("s-1"));
        // Same pid, but a different process now (created later): the session is gone.
        let reused = FakeProbe::default().with(9, Proc::Alive { created_ms: now - 5_000 });
        let s = r.scan(now, &reused);
        assert_eq!(s.leads[0].stop, Some(StopReason::Vanished));
        // Session file half-written: the last known info is kept.
        d.write(".claude/sessions/9.json", "{\"pid\": 9, \"sess");
        let s = r.scan(now, &alive);
        assert_eq!(s.leads.len(), 1);
    }
}
