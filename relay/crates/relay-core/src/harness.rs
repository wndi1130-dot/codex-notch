//! Worker runs recorded by the local harness, one Dispatch each:
//! `state/detach/<lane>/<run>/` (DeepSeek, Antigravity, COS web GPT, Codex consult) and
//! `operations/op-*/` (Codex worker hand-offs).
//!
//! The rule that matters: a run is "running" only while there is live evidence. A start record
//! with a dead process and no end record is Lost, never Running.

use crate::files::{self, JsonRead, Stamp};
use crate::probe::{run_liveness, Liveness, ProcessProbe};
use crate::state::{Destination, Dispatch, DispatchState, Lane, Vendor};
use crate::text::{basename, looks_like_quota, norm_path, pretty_model, provider_label, short};
use crate::time::{parse_iso_ms, parse_kst_run_id_ms};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub const DETACH_LANES: &[&str] = &["ds-worker", "codex-consult", "codex-fallback", "agy-worker", "agy-lane-rs", "jbnu-gpt", "pro-review"];
/// Same horizon as the harness's own worker display.
pub const RECENT_MS: i64 = 12 * 3600 * 1000;
pub const HEARTBEAT_STALE_MS: i64 = 120_000;
/// Remote COS `ask` (`wait_v5`) rewrites `receipt.json` every poll (~15s); allow SSH reconnect slack.
pub const REMOTE_ASK_STALE_MS: i64 = 180_000;
/// Remote COS async `send` does not keep polling locally; cap active display to avoid false running.
pub const REMOTE_SEND_STALE_MS: i64 = 10 * 60_000;
/// With no way to check the process, a run that wrote nothing for this long is treated as gone.
pub const QUIET_LOST_MS: i64 = 10 * 60_000;
/// An operation folder with no launcher output after this long never started.
pub const NEVER_STARTED_MS: i64 = 10 * 60_000;
/// Operation folders searched for a run still in progress (see `scan_records`).
const OP_POOL_MS: i64 = 3 * 24 * 3600 * 1000;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunRecord {
    pub id: String,
    pub lane_tag: String,
    pub started_ms: Option<i64>,
    pub ended_ms: Option<i64>,
    pub status_state: Option<String>,
    pub status_corrupt: bool,
    pub exit_code: Option<i64>,
    pub pids: Vec<u32>,
    pub heartbeat_ms: Option<i64>,
    /// Newest modification time among the run's files.
    pub last_evidence_ms: i64,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub provider: Option<String>,
    pub cwd: Option<String>,
    pub session_id: Option<String>,
    pub task: Option<String>,
    pub log_tail: String,
    pub launched: bool,
    /// The process the calling session waits in. It runs inside that session's process tree, so
    /// while it lives its ancestors name the session even when the record does not.
    pub waiter_pid: Option<u32>,
    /// DeepSeek: the provider the worker tried first, when another one took the run.
    pub rerouted_from: Option<String>,
    /// DeepSeek receipt line 「판정 F-DENIED · exit 8 — 도구 거부 1건 — …」: code and reason.
    pub verdict_code: Option<String>,
    pub verdict_msg: Option<String>,
    /// codex-worker 2.x `native/status.json`: how a terminal run ended (`complete`, `cancelled`,
    /// `partial`, `failed`) and its failure code (`F-CANCELLED`, `F-VERIFY`, `F-LIMIT`, …).
    pub result: Option<String>,
    pub failure_code: Option<String>,
    /// The pids are the run's own long-lived processes (codex-worker 2.x supervisor and codex):
    /// when they are confirmed gone, the run is gone, whatever its last heartbeat says.
    pub exact_pids: bool,
    /// The codex process of a running codex-worker 2.x run: its creation time is when the run
    /// actually started (the record's `started_at` is when it was queued).
    pub run_pid: Option<u32>,
    /// Normalized `--out` file path (remote COS receipts) used to link Antigravity callers.
    pub out_path: Option<String>,
    /// Remote COS command (`"ask"` or `"send"`).
    pub remote_command: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Verdict {
    pub state: DispatchState,
    pub ended_at: Option<i64>,
    pub reason: Option<String>,
}

fn verdict(state: DispatchState, ended_at: Option<i64>, reason: Option<&str>) -> Verdict {
    Verdict { state, ended_at, reason: reason.map(str::to_string) }
}

const TERMINAL_WORDS: &[&str] =
    &["terminal", "done", "completed", "complete", "finished", "failed", "error", "exited", "stopped", "cancelled", "canceled"];

/// Decides what a run is doing from its records and whether its processes are alive.
pub fn classify(rec: &RunRecord, live: Liveness, now: i64) -> Verdict {
    let ended = rec.ended_ms.or(Some(rec.last_evidence_ms));
    let quota = looks_like_quota(&rec.log_tail);
    // The DeepSeek worker says itself how it ended; its log also mentions balances while it
    // merely picks a provider, which is not a stop.
    if let (Some(_), Some(code)) = (rec.exit_code, rec.verdict_code.as_deref()) {
        return match code {
            "OK" => verdict(DispatchState::Done, ended, None),
            "F-BUDGET" => verdict(DispatchState::QuotaStopped, ended, Some("잔액 부족으로 멈춤")),
            c => Verdict { state: DispatchState::Failed, ended_at: ended, reason: Some(rec.verdict_msg.clone().unwrap_or_else(|| c.to_string())) },
        };
    }
    // codex-worker 2.x says itself how a run ended; its exit code (65 for every failure, a
    // cancel included) says less.
    if rec.result.is_some() || rec.failure_code.is_some() {
        let code = rec.failure_code.as_deref().unwrap_or("");
        let result = rec.result.as_deref().unwrap_or("");
        // The failure code decides when there is one: stderr echoes codex's own output, which can
        // talk about limits without being stopped by one. Log words only when no code was written.
        let limit = if code.is_empty() { quota } else { code.contains("LIMIT") || code.contains("BUDGET") };
        return match (result, code) {
            ("complete", "") => verdict(DispatchState::Done, ended, None),
            ("cancelled", _) | (_, "F-CANCELLED") => verdict(DispatchState::Lost, ended, Some("취소됨")),
            _ if limit => verdict(DispatchState::QuotaStopped, ended, Some("한도·잔액 부족으로 멈춤")),
            ("partial", c) => Verdict { state: DispatchState::Failed, ended_at: ended, reason: Some(if c.is_empty() { "일부만 끝남".into() } else { format!("일부만 끝남 · {c}") }) },
            (r, "") => Verdict { state: DispatchState::Failed, ended_at: ended, reason: Some(if r.is_empty() { "실패".into() } else { r.to_string() }) },
            (_, c) => Verdict { state: DispatchState::Failed, ended_at: ended, reason: Some(c.to_string()) },
        };
    }
    if let Some(code) = rec.exit_code {
        return match (code, quota) {
            (0, _) => verdict(DispatchState::Done, ended, None),
            (_, true) => verdict(DispatchState::QuotaStopped, ended, Some("한도·잔액 부족으로 멈춤")),
            (c, false) => Verdict { state: DispatchState::Failed, ended_at: ended, reason: Some(format!("종료 코드 {c}")) },
        };
    }
    let terminal = rec.status_state.as_deref().map(|s| TERMINAL_WORDS.contains(&s.to_lowercase().as_str())).unwrap_or(false);
    if terminal {
        return if quota {
            verdict(DispatchState::QuotaStopped, ended, Some("한도·잔액 부족으로 멈춤"))
        } else {
            verdict(DispatchState::Failed, ended, Some("종료 코드 없이 끝남"))
        };
    }
    if !rec.launched {
        // Handed off but nothing runs it yet: waiting, never counted as running (Astra review
        // 2026-11-14: a prepared op was counted among running work for 10 minutes).
        return if now - rec.started_ms.unwrap_or(rec.last_evidence_ms) <= NEVER_STARTED_MS {
            verdict(DispatchState::Queued, None, Some("시작 준비 중"))
        } else {
            verdict(DispatchState::Lost, ended, Some("시작되지 않음"))
        };
    }
    // A heartbeat stamped ahead of now was written before the clock was set back: its real age
    // is unknown, so it proves nothing until the next one arrives.
    let heartbeat_fresh = rec.heartbeat_ms.map(|h| now - h <= HEARTBEAT_STALE_MS && h <= now + 5_000).unwrap_or(false);
    let gone = |why: &str| -> Verdict {
        let at = Some(rec.heartbeat_ms.unwrap_or(0).max(rec.last_evidence_ms));
        if quota {
            verdict(DispatchState::QuotaStopped, at, Some("한도·잔액 부족 뒤 프로세스가 끝남"))
        } else {
            verdict(DispatchState::Lost, at, Some(why))
        }
    };
    // Waiting its turn in the worker queue: handed off, not running. Its supervisor holds it.
    if rec.status_state.as_deref() == Some("queued") {
        return match live {
            Liveness::Alive => verdict(DispatchState::Queued, None, Some("차례 기다리는 중")),
            Liveness::Dead if rec.exact_pids => gone("기다리던 중 감독자가 사라짐"),
            _ if heartbeat_fresh => verdict(DispatchState::Queued, None, Some("차례 기다리는 중")),
            _ => gone("기다리던 중 감독자가 사라짐"),
        };
    }
    match live {
        Liveness::Alive => verdict(DispatchState::Running, None, None),
        // An operation records its supervisor and codex pids with their start: when both are
        // confirmed gone, a heartbeat from before they died proves nothing.
        Liveness::Dead if rec.exact_pids => gone("끝 기록 없이 프로세스가 사라짐"),
        Liveness::Dead if heartbeat_fresh => verdict(DispatchState::Running, None, None),
        Liveness::Dead => gone("끝 기록 없이 프로세스가 사라짐"),
        Liveness::Unknown if heartbeat_fresh => verdict(DispatchState::Running, None, None),
        Liveness::Unknown if rec.heartbeat_ms.is_some() => gone("심장박동이 끊김"),
        Liveness::Unknown if now - rec.last_evidence_ms <= QUIET_LOST_MS => verdict(DispatchState::Running, None, None),
        Liveness::Unknown => gone("기록이 오래 멈춤"),
    }
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

fn flag(argv: &[String], names: &[&str]) -> Option<String> {
    for (i, a) in argv.iter().enumerate() {
        for n in names {
            if a == n {
                return argv.get(i + 1).filter(|v| !v.starts_with("--")).cloned();
            }
            if let Some(v) = a.strip_prefix(&format!("{n}=")) {
                return Some(v.to_string());
            }
        }
    }
    None
}

fn pid(v: &Value) -> Option<u32> {
    v.as_u64().map(|n| n as u32).or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())).filter(|&p| p > 0)
}

fn str_of(v: &Value) -> Option<String> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

/// DeepSeek worker provider picks, from lines such as
/// `[자동 선택] coral(잔액 $0.25 < 하한 $0.50) → river(선택)` (the worker moves to the next account
/// when a balance runs low, also in the middle of a run). Returns the provider tried first and the
/// one that took the run last; None for the latter when every provider was skipped.
pub fn ds_picks(log: &str) -> Option<(String, Option<String>)> {
    let mut first: Option<String> = None;
    let mut chosen = None;
    for line in log.lines() {
        let Some(i) = line.find("[자동 선택]") else { continue };
        let mut picked = None;
        for part in line[i + "[자동 선택]".len()..].split('→') {
            let part = part.trim();
            let name = part.split('(').next().unwrap_or("").trim();
            if name.is_empty() {
                continue;
            }
            first.get_or_insert_with(|| name.to_string());
            if part.contains("(선택)") {
                picked = Some(name.to_string());
            }
        }
        chosen = picked;
    }
    first.map(|f| (f, chosen))
}

/// `판정 F-DENIED · exit 8 — 도구 거부 1건 — 성공으로 세지 않는다…` → ("F-DENIED", "도구 거부 1건").
pub fn ds_verdict(log: &str) -> Option<(String, Option<String>)> {
    let line = log.lines().rev().map(str::trim).find(|l| l.starts_with("판정 "))?;
    let rest = line["판정 ".len()..].trim();
    let code = rest.split_whitespace().next()?.to_string();
    let msg = rest.split(" — ").nth(1).map(|m| short(m.trim(), 24)).filter(|m| !m.is_empty());
    Some((code, msg))
}

/// The worker's log without its provider-picking lines, for the quota check.
fn ds_quota_text(log: &str) -> String {
    log.lines().filter(|l| !l.contains("[자동 선택]") && !l.contains("[크레딧 바닥]") && !l.contains("제공처 자동")).collect::<Vec<_>>().join("\n")
}

/// First meaningful line of a prompt file, as a task label.
fn prompt_title(path: &str) -> Option<String> {
    let text = files::read_trimmed(Path::new(path), 2048)?;
    text.lines().map(|l| l.trim().trim_start_matches('#').trim()).find(|l| !l.is_empty()).map(|l| short(l, 40))
}

fn newest_mtime(paths: &[PathBuf]) -> i64 {
    paths.iter().filter_map(|p| files::mtime_ms(p)).max().unwrap_or(0)
}

pub fn parse_detach(lane: &str, dir: &Path) -> RunRecord {
    let run = dir.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let mut rec = RunRecord { id: format!("{lane}/{run}"), lane_tag: lane.to_string(), launched: true, ..Default::default() };
    let cmd_path = dir.join("cmd.json");
    if let JsonRead::Ok(cmd) = files::read_json(&cmd_path) {
        let argv = strings(&cmd["argv"]);
        rec.model = flag(&argv, &["--model", "-m"]);
        rec.effort = flag(&argv, &["--effort"]);
        rec.provider = flag(&argv, &["--provider"]);
        // The folder the calling session ran it from, not the worker's own `--cwd`/`--repo`
        // (a scratch folder or a worktree): that is what finds the session when nothing else does.
        rec.cwd = str_of(&cmd["cwd"]).or_else(|| flag(&argv, &["--cwd", "--repo"]));
        rec.waiter_pid = pid(&cmd["waiter_pid"]);
        // Written by detach_run.py from CLAUDE_CODE_SESSION_ID since 2026-10-29.
        rec.session_id = session_ref(&cmd["session_id"]);
        if lane == "ds-worker" {
            if let Some(file) = flag(&argv, &["--file"]) {
                rec.session_id = rec.session_id.or_else(|| extract_agy_brain_session(&file));
                if Path::new(&file).is_absolute() {
                    rec.out_path = Some(format!("ds-file:{}", norm_path(&file)));
                }
            }
        }
        rec.task = match lane {
            "pro-review" => flag(&argv, &["--title"]).map(|t| short(&t, 40)),
            "agy-worker" => flag(&argv, &["--task"]).map(|t| short(&t, 40)),
            "ds-worker" => flag(&argv, &["--file"]).and_then(|f| prompt_title(&f)),
            _ => None,
        };
        if let Some(p) = pid(&cmd["waiter_pid"]) {
            rec.pids.push(p);
        }
    }
    let args_path = dir.join("args.json");
    if let JsonRead::Ok(args) = files::read_json(&args_path) {
        let argv = strings(&args["args"]);
        rec.model = rec.model.or_else(|| flag(&argv, &["--model", "-m"]));
        rec.effort = rec.effort.or_else(|| flag(&argv, &["-c"]).and_then(|c| c.strip_prefix("model_reasoning_effort=").map(|e| e.trim_matches('"').to_string())));
        rec.session_id = str_of(&args["source_session_id"]).or(rec.session_id.take());
        rec.started_ms = args["started_at"].as_str().and_then(parse_iso_ms);
        if let Some(p) = pid(&args["waiter_pid"]) {
            rec.pids.push(p);
            rec.waiter_pid = rec.waiter_pid.or(Some(p));
        }
        rec.task = rec.task.or(Some("의견 요청".into()));
    }
    let status_path = dir.join("status.json");
    match files::read_json(&status_path) {
        JsonRead::Ok(st) => {
            rec.status_state = str_of(&st["state"]);
            rec.exit_code = st["exit"].as_i64();
            rec.started_ms = st["started_at"].as_str().and_then(parse_iso_ms).or(rec.started_ms);
            rec.ended_ms = st["ended_at"].as_str().and_then(parse_iso_ms);
            // Real workers first; the waiter only proves someone is still waiting.
            let mut pids: Vec<u32> = [&st["child_pid"], &st["runner_pid"]].iter().filter_map(|v| pid(v)).collect();
            if !pids.is_empty() {
                pids.dedup();
                rec.pids = pids;
            }
        }
        JsonRead::Corrupt => rec.status_corrupt = true,
        JsonRead::Missing => {}
    }
    if let Some(t) = files::read_trimmed(&dir.join("exit.txt"), 64) {
        rec.exit_code = t.parse::<i64>().ok().or(if t.is_empty() { rec.exit_code } else { Some(-1) });
    }
    let out = dir.join("out.log");
    let err = dir.join("err.log");
    rec.last_evidence_ms = newest_mtime(&[cmd_path.clone(), args_path, status_path, out.clone(), err.clone(), dir.join("exit.txt")]);
    if rec.started_ms.is_none() {
        rec.started_ms = files::mtime_ms(&cmd_path).or(Some(rec.last_evidence_ms));
    }
    rec.log_tail = files::read_tail_text(&err, 4096) + "\n" + &files::read_tail_text(&out, 2048);
    if lane == "ds-worker" {
        // Picks are printed first and the receipt last; a long run pushes the picks out of the tail.
        let head = files::read_trimmed(&err, 8192).unwrap_or_default();
        if let Some((first, chosen)) = ds_picks(&format!("{head}\n{}", rec.log_tail)) {
            if rec.provider.is_none() {
                rec.provider = chosen.clone().or(Some(first.clone()));
            }
            if chosen.as_deref().is_some_and(|c| c != first) {
                rec.rerouted_from = Some(first);
            }
            if chosen.is_none() {
                // Every provider was short: the run cannot have started on any of them.
                rec.verdict_code = rec.verdict_code.take().or(Some("F-BUDGET".into()));
            }
        }
        if let Some((code, msg)) = ds_verdict(&rec.log_tail) {
            rec.verdict_code = Some(code);
            rec.verdict_msg = msg;
        }
        rec.log_tail = ds_quota_text(&rec.log_tail);
    }
    rec
}

/// A session id an operation record names, or None for the placeholders launchers write when no
/// session was handed to them (`claude-code-session`, `operator_bind_required`, `pid-<n>`): those
/// name nothing on screen and would hide the folder match that does.
fn session_ref(v: &Value) -> Option<String> {
    str_of(v).filter(|s| !s.starts_with("pid-") && !matches!(s.as_str(), "claude-code-session" | "operator_bind_required"))
}

pub fn parse_operation(dir: &Path) -> Option<RunRecord> {
    let op = files::read_json(&dir.join("operation.json")).ok()?;
    let id = str_of(&op["operation_id"])?;
    let mut rec = RunRecord { id, lane_tag: "operation".into(), ..Default::default() };
    rec.started_ms = op["created_at"].as_str().and_then(parse_iso_ms);
    rec.session_id = session_ref(&op["run_identity"]["source_exact_session_id"]).or_else(|| session_ref(&op["owner_before"]));
    rec.cwd = str_of(&op["workdir"]);
    rec.task = str_of(&op["goal"]).map(|g| short(&g, 40));
    let native = dir.join("native");
    // codex-worker 2.x (from 2026-11-02): its supervisor writes `native/spec.json` and keeps
    // `native/status.json` (queued → running → terminal, heartbeat, pids) up to date.
    if native.join("status.json").exists() || native.join("spec.json").exists() {
        parse_worker2(&mut rec, &native, dir);
        return Some(rec);
    }
    let status_path = native.join("launcher-out.txt.status.json");
    let args_path = native.join("launcher-out.txt.args.json");
    let log_path = native.join("launcher-out.txt");
    rec.launched = native.is_dir() && (status_path.exists() || log_path.exists());
    if let JsonRead::Ok(args) = files::read_json(&args_path) {
        rec.model = str_of(&args["Model"]);
        rec.effort = str_of(&args["Effort"]);
        // The launcher writes its own "pid-<n>" here when no session was handed to it; that names a
        // process, not a session, and would hide the operation's real source session.
        rec.session_id = str_of(&args["OwnerSession"]).filter(|s| !s.starts_with("pid-")).or(rec.session_id);
        rec.cwd = str_of(&args["Workdir"]).or(rec.cwd);
    }
    match files::read_json(&status_path) {
        JsonRead::Ok(st) => {
            rec.status_state = str_of(&st["state"]);
            rec.exit_code = st["exit"].as_i64();
            rec.heartbeat_ms = st["heartbeat"].as_str().and_then(parse_iso_ms);
            rec.pids = [&st["codex_pid"], &st["supervisor_pid"]].iter().filter_map(|v| pid(v)).collect();
        }
        JsonRead::Corrupt => rec.status_corrupt = true,
        JsonRead::Missing => {}
    }
    rec.last_evidence_ms = newest_mtime(&[dir.join("operation.json"), status_path, args_path, log_path.clone()]);
    rec.log_tail = files::read_tail_text(&log_path, 4096);
    Some(rec)
}

/// The codex-worker 2.x layout of an operation's `native` folder.
fn parse_worker2(rec: &mut RunRecord, native: &Path, dir: &Path) {
    let spec_path = native.join("spec.json");
    let status_path = native.join("status.json");
    let log_path = native.join("stderr.txt");
    if let JsonRead::Ok(spec) = files::read_json(&spec_path) {
        rec.model = str_of(&spec["model"]);
        rec.effort = str_of(&spec["effort"]);
        rec.cwd = str_of(&spec["workdir"]).or(rec.cwd.take());
        rec.session_id = session_ref(&spec["source_session"]).or(rec.session_id.take());
    }
    match files::read_json(&status_path) {
        JsonRead::Ok(st) => {
            // The supervisor wrote it: the run was handed to a live queue, whatever it does now.
            rec.launched = true;
            rec.status_state = str_of(&st["state"]);
            rec.result = str_of(&st["result"]);
            rec.failure_code = str_of(&st["failure_code"]);
            rec.exit_code = st["exit"].as_i64();
            rec.heartbeat_ms = st["heartbeat"].as_str().and_then(parse_iso_ms);
            rec.started_ms = st["started_at"].as_str().and_then(parse_iso_ms).or(rec.started_ms);
            rec.model = rec.model.take().or_else(|| str_of(&st["model"]));
            rec.effort = rec.effort.take().or_else(|| str_of(&st["effort"]));
            // The supervisor first: it lives from queueing to the end, codex only while it runs.
            rec.pids = [&st["supervisor_pid"], &st["codex_pid"]].iter().filter_map(|v| pid(v)).collect();
            rec.exact_pids = !rec.pids.is_empty();
            rec.run_pid = pid(&st["codex_pid"]);
            if rec.status_state.as_deref() == Some("terminal") {
                // No end stamp of its own: the last heartbeat is written as it ends.
                rec.ended_ms = rec.heartbeat_ms;
            }
        }
        // Half-written right now: the scanner keeps the last good record (the next write fixes it).
        JsonRead::Corrupt => rec.status_corrupt = true,
        JsonRead::Missing => {}
    }
    rec.last_evidence_ms = newest_mtime(&[dir.join("operation.json"), spec_path, status_path, log_path.clone()]);
    rec.log_tail = files::read_tail_text(&log_path, 4096);
}

/// Extracts an Antigravity conversation UUID embedded in a `...\.gemini\antigravity\brain\<uuid>\...` path.
pub fn extract_agy_brain_session(path: &str) -> Option<String> {
    let norm = path.replace('/', "\\");
    let lower = norm.to_ascii_lowercase();
    let marker = "\\.gemini\\antigravity\\brain\\";
    let pos = lower.find(marker)?;
    let rest = &norm[pos + marker.len()..];
    let seg = rest.split('\\').next().unwrap_or("");
    // Standard 36-char hyphenated UUID (`8-4-4-4-12`).
    let b = seg.as_bytes();
    if b.len() == 36
        && b[8] == b'-'
        && b[13] == b'-'
        && b[18] == b'-'
        && b[23] == b'-'
        && b.iter().enumerate().all(|(i, c)| matches!(i, 8 | 13 | 18 | 23) || c.is_ascii_hexdigit())
    {
        return Some(seg.to_ascii_lowercase());
    }
    None
}

/// Parses a remote COS worker receipt under `work/pro-review-remote/<runId>/receipt.json`.
pub fn parse_remote_cos(dir: &Path) -> Option<RunRecord> {
    let receipt_path = dir.join("receipt.json");
    let v = match files::read_json(&receipt_path) {
        JsonRead::Ok(v) => v,
        JsonRead::Corrupt => {
            let run = dir.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            return Some(RunRecord { id: format!("cos-remote/{run}"), lane_tag: "pro-review-remote".into(), status_corrupt: true, ..Default::default() });
        }
        JsonRead::Missing => return None,
    };
    let run_id = str_of(&v["runId"]).or_else(|| dir.file_name().map(|s| s.to_string_lossy().into_owned()))?;
    let state = str_of(&v["state"]);
    if state.as_deref() == Some("fallback") {
        return None;
    }
    let job_path = dir.join("job.json");
    let job_val = files::read_json(&job_path).ok();

    let node = str_of(&v["node"]).unwrap_or_else(|| "oldlap".into());
    let effort = str_of(&v["effort"]);
    let model = str_of(&v["model"])
        .or_else(|| job_val.as_ref().and_then(|j| str_of(&j["model"])))
        .or_else(|| {
            if effort.as_deref().is_some_and(|e| e.eq_ignore_ascii_case("pro")) {
                Some("gpt-6-pro".into())
            } else {
                Some("gpt-6-2-thinking".into())
            }
        });
    let cwd = str_of(&v["localWorkdir"]);
    let raw_out = str_of(&v["outPath"]);
    let session_id = cwd
        .as_deref()
        .and_then(extract_agy_brain_session)
        .or_else(|| raw_out.as_deref().and_then(extract_agy_brain_session));
    let out_path = raw_out.as_deref().map(norm_path);
    let task = raw_out
        .as_deref()
        .map(|p| {
            let name = basename(p);
            let stem = name.strip_suffix(".md").or_else(|| name.strip_suffix(".txt")).unwrap_or(&name);
            short(stem, 36)
        })
        .filter(|t| !t.is_empty())
        .or_else(|| cwd.as_deref().map(|c| short(&basename(c), 36)).filter(|t| !t.is_empty()));
    let receipt_mtime = files::mtime_ms(&receipt_path).unwrap_or(0);
    let updated_ms = v["updatedAtMs"].as_i64().filter(|&t| t > 0).unwrap_or(receipt_mtime);
    let started_ms = parse_kst_run_id_ms(&run_id).or(Some(updated_ms));
    let exit_code = v["exitCode"].as_i64().or_else(|| v["remoteExitCode"].as_i64());
    let outcome = str_of(&v["outcome"]).or_else(|| job_val.as_ref().and_then(|j| str_of(&j["outcome"])));
    let apply_err = str_of(&v["apply"]["error"]);
    let log_tail = [outcome.as_deref().unwrap_or(""), apply_err.as_deref().unwrap_or("")].join("\n");

    Some(RunRecord {
        id: format!("cos-remote/{run_id}"),
        lane_tag: "pro-review-remote".into(),
        started_ms,
        ended_ms: matches!(state.as_deref(), Some("done" | "collected" | "failed" | "apply_failed")).then_some(updated_ms).or_else(|| exit_code.map(|_| updated_ms)),
        status_state: state,
        exit_code,
        last_evidence_ms: updated_ms,
        model,
        effort,
        provider: Some(node),
        cwd,
        session_id,
        task,
        log_tail,
        launched: true,
        result: outcome,
        out_path,
        remote_command: str_of(&v["command"]),
        ..Default::default()
    })
}

/// Classifies a remote COS worker receipt (`work/pro-review-remote/<runId>/receipt.json`).
pub fn classify_remote_cos(rec: &RunRecord, now: i64) -> Verdict {
    let ended = rec.ended_ms.or(Some(rec.last_evidence_ms));
    let quota = looks_like_quota(&rec.log_tail);
    match rec.status_state.as_deref() {
        Some("done" | "collected") => verdict(DispatchState::Done, ended, None),
        Some("apply_failed") => verdict(DispatchState::Failed, ended, Some("패치 적용 실패")),
        Some("failed") => {
            if quota {
                verdict(DispatchState::QuotaStopped, ended, Some("한도 부족으로 멈춤"))
            } else {
                let msg = rec.result.as_deref().map(|s| short(s, 24));
                Verdict { state: DispatchState::Failed, ended_at: ended, reason: msg.or_else(|| Some("실패".into())) }
            }
        }
        Some("submitting") => {
            let fresh = now - rec.last_evidence_ms <= NEVER_STARTED_MS && rec.last_evidence_ms <= now + 5_000;
            if fresh {
                verdict(DispatchState::Queued, None, Some("원격 전송 중"))
            } else {
                verdict(DispatchState::Lost, ended, Some("전송 시간 초과"))
            }
        }
        Some("running") => {
            let limit = if rec.remote_command.as_deref() == Some("send") { REMOTE_SEND_STALE_MS } else { REMOTE_ASK_STALE_MS };
            let fresh = now - rec.last_evidence_ms <= limit && rec.last_evidence_ms <= now + 5_000;
            if fresh {
                verdict(DispatchState::Running, None, None)
            } else if quota {
                verdict(DispatchState::QuotaStopped, ended, Some("한도 부족으로 멈춤"))
            } else {
                let why = if rec.remote_command.as_deref() == Some("send") { "비동기 상태 미확인" } else { "원격 응답이 끊김" };
                verdict(DispatchState::Lost, ended, Some(why))
            }
        }
        None => match rec.exit_code {
            Some(0) => verdict(DispatchState::Done, ended, None),
            Some(_) if quota => verdict(DispatchState::QuotaStopped, ended, Some("한도 부족으로 멈춤")),
            Some(c) => verdict(DispatchState::Failed, ended, Some(&format!("종료 코드 {c}"))),
            None => verdict(DispatchState::Lost, ended, Some("상태 기록 없음")),
        },
        Some(other) => {
            if TERMINAL_WORDS.contains(&other.to_lowercase().as_str()) {
                verdict(DispatchState::Failed, ended, Some(other))
            } else {
                verdict(DispatchState::Lost, ended, Some(other))
            }
        }
    }
}

/// Lane and destination node for a run.
pub fn destination(rec: &RunRecord) -> (Lane, Destination) {
    let model = rec.model.clone().unwrap_or_default();
    match rec.lane_tag.as_str() {
        "ds-worker" => {
            let raw = rec.provider.clone().unwrap_or_else(|| "deepseek".into());
            let label = provider_label(&raw);
            (Lane::DeepseekWorker, Destination { key: format!("ds:{}", raw.to_lowercase()), label: label.clone(), lane: Lane::DeepseekWorker, vendor: None, provider: Some(label) })
        }
        "agy-worker" | "agy-lane-rs" => {
            let label = if model.is_empty() { "Antigravity".to_string() } else { pretty_model(&model) };
            (Lane::Antigravity, Destination { key: format!("agy:{}", model.to_lowercase()), label, lane: Lane::Antigravity, vendor: Some(Vendor::Google), provider: None })
        }
        "pro-review" => {
            let label = match model.as_str() {
                "" => "웹 ChatGPT".to_string(),
                m => format!("{} · 웹", pretty_model(m)),
            };
            (Lane::CosWebGpt, Destination { key: format!("cos:{}", model.to_lowercase()), label, lane: Lane::CosWebGpt, vendor: Some(Vendor::Openai), provider: None })
        }
        "pro-review-remote" => {
            let node = rec.provider.clone().unwrap_or_else(|| "oldlap".into());
            let label = if model.is_empty() { format!("웹 ChatGPT · {node}") } else { format!("{} · {node}", pretty_model(&model)) };
            (
                Lane::CosWebGpt,
                Destination {
                    key: format!("cos:{}:{}", node.to_lowercase(), model.to_lowercase()),
                    label,
                    lane: Lane::CosWebGpt,
                    vendor: Some(Vendor::Openai),
                    provider: Some(node),
                },
            )
        }
        "jbnu-gpt" => (Lane::Other, Destination { key: "jbnu".into(), label: "JBNU GPT".into(), lane: Lane::Other, vendor: None, provider: None }),
        _ => {
            let label = if model.is_empty() { "Codex 워커".to_string() } else { format!("Codex · {}", pretty_model(&model)) };
            (Lane::CodexWorker, Destination { key: format!("codex:{}", model.to_lowercase()), label, lane: Lane::CodexWorker, vendor: Some(Vendor::Openai), provider: None })
        }
    }
}

pub fn to_dispatch(rec: &RunRecord, v: &Verdict) -> Dispatch {
    let (lane, dest) = destination(rec);
    Dispatch {
        id: rec.id.clone(),
        from_lead: rec.session_id.clone(),
        origin_cwd: rec.cwd.clone(),
        lane,
        dest,
        model: rec.model.as_deref().map(pretty_model),
        effort: rec.effort.clone(),
        task: rec.task.clone(),
        state: v.state,
        started_at: rec.started_ms.unwrap_or(rec.last_evidence_ms),
        ended_at: v.ended_at,
        reason: v.reason.clone(),
        rerouted_from: rec.rerouted_from.as_ref().map(|p| format!("ds:{}", p.to_lowercase())),
        from_hint: None,
        tokens: None,
    }
}

/// Exited more than two minutes ago: its record is final.
fn settled(r: &RunRecord, now: i64) -> bool {
    r.exit_code.is_some() && now - r.last_evidence_ms > 120_000
}

/// Signature of a run folder: re-parse only when one of its files changed.
fn signature(paths: &[PathBuf]) -> Vec<Option<Stamp>> {
    paths.iter().map(|p| files::stamp(p)).collect()
}

fn detach_files(dir: &Path) -> Vec<PathBuf> {
    ["cmd.json", "args.json", "status.json", "exit.txt", "out.log", "err.log"].iter().map(|f| dir.join(f)).collect()
}

fn remote_cos_files(dir: &Path) -> Vec<PathBuf> {
    vec![dir.join("receipt.json"), dir.join("job.json")]
}

fn op_files(dir: &Path) -> Vec<PathBuf> {
    let n = dir.join("native");
    vec![
        dir.join("operation.json"),
        n.join("launcher-out.txt.status.json"),
        n.join("launcher-out.txt.args.json"),
        n.join("launcher-out.txt"),
        n.join("spec.json"),
        n.join("status.json"),
        n.join("stderr.txt"),
    ]
}

pub struct HarnessScanner {
    root: PathBuf,
    cache: HashMap<PathBuf, (Vec<Option<Stamp>>, Option<RunRecord>)>,
    /// Run id → session found through the waiter's ancestors while it was alive; kept after the
    /// waiter is gone, since nothing else can tell two sessions in one folder apart.
    links: HashMap<String, String>,
    /// Operation folders older than 12 hours whose `native` folder was quiet too: never read again.
    retired: std::collections::HashSet<PathBuf>,
    /// Per searched folder: (its own time, when listed, the listing). The run folders under
    /// `state/detach/*` and `operations` hold thousands of entries; listing them every 3 s was most
    /// of the scan (2026-11-15). A new run folder changes the parent's time and is seen at once.
    listings: HashMap<PathBuf, Listing>,
}

struct Listing {
    /// The searched folder's own time when it was listed.
    folder_ms: Option<i64>,
    listed_at: i64,
    dirs: Vec<(PathBuf, i64)>,
}

/// A cached listing is redone at least this often, so folders age out of the time window.
const RELIST_MS: i64 = 60_000;

pub struct HarnessScan {
    pub dispatches: Vec<Dispatch>,
    /// Dispatch id → normalized `--out` path (for linking remote COS runs back to Antigravity callers).
    pub out_paths: HashMap<String, String>,
}

impl HarnessScanner {
    pub fn new(root: PathBuf) -> Self {
        Self { root, cache: HashMap::new(), links: HashMap::new(), retired: Default::default(), listings: HashMap::new() }
    }

    /// `files::recent_dirs`, listed again only when the folder itself changed or `RELIST_MS` passed.
    fn recent(&mut self, dir: PathBuf, since: i64, now: i64) -> Vec<(PathBuf, i64)> {
        let stamp = files::mtime_ms(&dir);
        let fresh = matches!(self.listings.get(&dir), Some(l) if l.folder_ms == stamp && stamp.is_some() && now >= l.listed_at && now - l.listed_at < RELIST_MS);
        if !fresh {
            // Listed back to the oldest window any caller asks for; each call filters its own.
            let dirs = files::recent_dirs(&dir, now - OP_POOL_MS);
            self.listings.insert(dir.clone(), Listing { folder_ms: stamp, listed_at: now, dirs });
        }
        self.listings.get(&dir).map(|l| l.dirs.iter().filter(|(_, m)| *m >= since).cloned().collect()).unwrap_or_default()
    }

    /// Finds the calling session of runs whose record names none: walks up from the live waiter
    /// process to a session process in `owners` (pid → session id). One process list per scan,
    /// and only when such a run exists.
    fn link_owners(&mut self, now: i64, probe: &dyn ProcessProbe, owners: &HashMap<u32, String>) {
        if owners.is_empty() {
            return;
        }
        let mut parents: Option<HashMap<u32, u32>> = None;
        for (_, rec) in self.cache.values() {
            let Some(r) = rec else { continue };
            let Some(waiter) = r.waiter_pid else { continue };
            if r.session_id.is_some() || self.links.contains_key(&r.id) || settled(r, now) {
                continue;
            }
            if run_liveness(probe, &[waiter], r.started_ms) != Liveness::Alive {
                continue;
            }
            let parents = parents.get_or_insert_with(|| probe.parents());
            if let Some(owner) = crate::probe::owner_of(parents, waiter, owners) {
                self.links.insert(r.id.clone(), owner);
            }
        }
    }

    pub fn scan(&mut self, now: i64, probe: &dyn ProcessProbe, owners: &HashMap<u32, String>) -> Vec<Dispatch> {
        self.scan_ext(now, probe, owners).dispatches
    }

    pub fn scan_ext(&mut self, now: i64, probe: &dyn ProcessProbe, owners: &HashMap<u32, String>) -> HarnessScan {
        let (mut dispatches, out_paths) = self.scan_records(now, probe);
        self.link_owners(now, probe, owners);
        for d in &mut dispatches {
            if d.from_lead.is_none() {
                d.from_lead = self.links.get(&d.id).cloned();
            }
        }
        let ids: std::collections::HashSet<&String> = dispatches.iter().map(|d| &d.id).collect();
        self.links.retain(|k, _| ids.contains(k));
        HarnessScan { dispatches, out_paths }
    }

    fn scan_records(&mut self, now: i64, probe: &dyn ProcessProbe) -> (Vec<Dispatch>, HashMap<String, String>) {
        let mut out = Vec::new();
        let mut out_paths = HashMap::new();
        let mut seen = Vec::new();
        for lane in DETACH_LANES {
            let lane_dir = self.root.join("state").join("detach").join(lane);
            for (dir, _) in self.recent(lane_dir, now - RECENT_MS, now) {
                // A run that exited a while ago does not change again: skip re-checking its files.
                if let Some((_, Some(r))) = self.cache.get(&dir) {
                    if settled(r, now) {
                        out.push(self.judge(r, now, probe));
                        seen.push(dir);
                        continue;
                    }
                }
                let sig = signature(&detach_files(&dir));
                let (cache_sig, rec) = match self.cache.get(&dir) {
                    Some((s, r)) if *s == sig => (Some(s.clone()), r.clone()),
                    Some((old_s, Some(old))) => {
                        let new = parse_detach(lane, &dir);
                        if new.status_corrupt {
                            (Some(old_s.clone()), Some(old.clone()))
                        } else {
                            (Some(sig), Some(new))
                        }
                    }
                    _ => {
                        let new = parse_detach(lane, &dir);
                        if new.status_corrupt {
                            (None, Some(new))
                        } else {
                            (Some(sig), Some(new))
                        }
                    }
                };
                if let Some(r) = &rec {
                    out.push(self.judge(r, now, probe));
                }
                if let Some(s) = cache_sig {
                    self.cache.insert(dir.clone(), (s, rec));
                }
                seen.push(dir);
            }
        }
        // Remote COS worker receipts (`work/pro-review-remote/<runId>/receipt.json`, e.g. --node oldlap).
        let remote_cos_dir = self.root.join("work").join("pro-review-remote");
        for (dir, _) in self.recent(remote_cos_dir, now - RECENT_MS, now) {
            let name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if name == "by-job" || name.starts_with('_') {
                continue;
            }
            if let Some((_, Some(r))) = self.cache.get(&dir) {
                if matches!(r.status_state.as_deref(), Some("done" | "collected" | "failed" | "apply_failed")) && now - r.last_evidence_ms > 120_000 {
                    let d = to_dispatch(r, &classify_remote_cos(r, now));
                    if let Some(op) = &r.out_path {
                        out_paths.insert(d.id.clone(), op.clone());
                    }
                    out.push(d);
                    seen.push(dir);
                    continue;
                }
            }
            let sig = signature(&remote_cos_files(&dir));
            let (cache_sig, rec) = match self.cache.get(&dir) {
                Some((s, r)) if *s == sig => (Some(s.clone()), r.clone()),
                Some((old_s, Some(old))) => match parse_remote_cos(&dir) {
                    Some(new) if new.status_corrupt => (Some(old_s.clone()), Some(old.clone())),
                    other => (Some(sig), other),
                },
                _ => match parse_remote_cos(&dir) {
                    Some(new) if new.status_corrupt => (None, None),
                    other => (Some(sig), other),
                },
            };
            if let Some(r) = &rec {
                let d = to_dispatch(r, &classify_remote_cos(r, now));
                if let Some(op) = &r.out_path {
                    out_paths.insert(d.id.clone(), op.clone());
                }
                out.push(d);
            }
            if let Some(s) = cache_sig {
                self.cache.insert(dir.clone(), (s, rec));
            }
            seen.push(dir);
        }
        // A codex-worker 2.x run rewrites only `native/status.json`, which leaves the operation
        // folder's own time at its creation: a run queued or running for more than 12 hours would
        // drop out (Astra review 2026-11-14). Folders of the last days are kept while their
        // `native` folder still changes.
        let mut pool = std::collections::HashSet::new();
        let ops_dir = self.root.join("operations");
        for (dir, made) in self.recent(ops_dir, now - OP_POOL_MS, now) {
            if !dir.file_name().map(|n| n.to_string_lossy().starts_with("op-")).unwrap_or(false) {
                continue;
            }
            pool.insert(dir.clone());
            if made < now - RECENT_MS {
                // Checked once: an operation quiet for 12 hours never runs again (a resume is a new
                // operation), so it is not looked at again (2026-11-15: ~700 checks every 3 s).
                if self.retired.contains(&dir) {
                    continue;
                }
                if files::mtime_ms(&dir.join("native")).is_none_or(|m| m < now - RECENT_MS) {
                    self.retired.insert(dir);
                    continue;
                }
            }
            if let Some((_, Some(r))) = self.cache.get(&dir) {
                if settled(r, now) {
                    out.push(self.judge(r, now, probe));
                    seen.push(dir);
                    continue;
                }
            }
            let sig = signature(&op_files(&dir));
            let (cache_sig, rec) = match self.cache.get(&dir) {
                Some((s, r)) if *s == sig => (Some(s.clone()), r.clone()),
                // A status file caught half-written keeps the last good reading AND its previous
                // stamp so the next scan retries once the transient lock/write completes (COS P1 #7).
                Some((old_s, Some(old))) => match parse_operation(&dir) {
                    Some(new) if new.status_corrupt => (Some(old_s.clone()), Some(old.clone())),
                    other => (Some(sig), other),
                },
                _ => match parse_operation(&dir) {
                    Some(new) if new.status_corrupt => (None, Some(new)),
                    other => (Some(sig), other),
                },
            };
            if let Some(r) = &rec {
                let d = self.judge(r, now, probe);
                // A folder prepared but never launched is not work anyone delegated.
                if !(d.state == DispatchState::Lost && !r.launched) {
                    out.push(d);
                }
            }
            if let Some(s) = cache_sig {
                self.cache.insert(dir.clone(), (s, rec));
            }
            seen.push(dir);
        }
        self.cache.retain(|k, _| seen.contains(k));
        for (_, record) in self.cache.values() {
            if let Some(r) = record.as_ref().filter(|r| r.lane_tag == "ds-worker") {
                if let Some(path) = &r.out_path {
                    out_paths.insert(r.id.clone(), path.clone());
                }
            }
        }
        self.retired.retain(|k| pool.contains(k));
        (out, out_paths)
    }

    fn judge(&self, rec: &RunRecord, now: i64, probe: &dyn ProcessProbe) -> Dispatch {
        let live = if rec.exit_code.is_some() { Liveness::Dead } else { run_liveness(probe, &rec.pids, rec.started_ms) };
        let mut d = to_dispatch(rec, &classify(rec, live, now));
        // A run that waited in the queue: its clock starts when codex started, not when it queued.
        if let (DispatchState::Running, Some(p)) = (d.state, rec.run_pid) {
            if let crate::probe::Proc::Alive { created_ms } = probe.probe(p) {
                if created_ms > d.started_at && created_ms <= now {
                    d.started_at = created_ms;
                }
            }
        }
        d
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use crate::probe::{FakeProbe, Proc};

    const NOW: i64 = 1_800_000_000_000;

    fn rec() -> RunRecord {
        RunRecord { id: "ds-worker/x".into(), lane_tag: "ds-worker".into(), started_ms: Some(NOW - 60_000), last_evidence_ms: NOW - 30_000, launched: true, ..Default::default() }
    }

    #[test]
    fn exit_zero_is_done() {
        let r = RunRecord { exit_code: Some(0), ..rec() };
        assert_eq!(classify(&r, Liveness::Dead, NOW).state, DispatchState::Done);
    }

    #[test]
    fn nonzero_exit_with_quota_words_is_quota_stop() {
        let r = RunRecord { exit_code: Some(1), log_tail: "error: 402 insufficient balance".into(), ..rec() };
        assert_eq!(classify(&r, Liveness::Dead, NOW).state, DispatchState::QuotaStopped);
        let r = RunRecord { exit_code: Some(1), log_tail: "panic: index out of range".into(), ..rec() };
        let v = classify(&r, Liveness::Dead, NOW);
        assert_eq!(v.state, DispatchState::Failed);
        assert_eq!(v.reason.as_deref(), Some("종료 코드 1"));
    }

    #[test]
    fn running_record_with_dead_process_is_lost() {
        let r = RunRecord { status_state: Some("running".into()), pids: vec![42], ..rec() };
        let v = classify(&r, Liveness::Dead, NOW);
        assert_eq!(v.state, DispatchState::Lost);
        assert!(v.ended_at.is_some());
    }

    #[test]
    fn killed_after_quota_message_is_quota_stop_not_lost() {
        let r = RunRecord { status_state: Some("running".into()), log_tail: "You've hit your usage limit".into(), ..rec() };
        assert_eq!(classify(&r, Liveness::Dead, NOW).state, DispatchState::QuotaStopped);
    }

    #[test]
    fn alive_process_is_running() {
        let r = RunRecord { status_state: Some("running".into()), ..rec() };
        assert_eq!(classify(&r, Liveness::Alive, NOW).state, DispatchState::Running);
    }

    #[test]
    fn heartbeat_decides_when_pids_cannot_be_checked() {
        let fresh = RunRecord { heartbeat_ms: Some(NOW - 30_000), ..rec() };
        assert_eq!(classify(&fresh, Liveness::Unknown, NOW).state, DispatchState::Running);
        let stale = RunRecord { heartbeat_ms: Some(NOW - 10 * 60_000), ..rec() };
        assert_eq!(classify(&stale, Liveness::Unknown, NOW).state, DispatchState::Lost);
        // Written before the clock was set back an hour: it does not keep a dead run alive.
        let ahead = RunRecord { heartbeat_ms: Some(NOW + 3_600_000), ..rec() };
        assert_ne!(classify(&ahead, Liveness::Dead, NOW).state, DispatchState::Running);
    }

    #[test]
    fn quiet_unknown_run_eventually_lost() {
        let r = RunRecord { last_evidence_ms: NOW - 60 * 60_000, ..rec() };
        assert_eq!(classify(&r, Liveness::Unknown, NOW).state, DispatchState::Lost);
        let r = RunRecord { last_evidence_ms: NOW - 60_000, ..rec() };
        assert_eq!(classify(&r, Liveness::Unknown, NOW).state, DispatchState::Running);
    }

    #[test]
    fn terminal_state_without_exit_code() {
        let r = RunRecord { status_state: Some("terminal".into()), ..rec() };
        assert_eq!(classify(&r, Liveness::Dead, NOW).state, DispatchState::Failed);
    }

    #[test]
    fn unlaunched_operation_expires() {
        let r = RunRecord { launched: false, started_ms: Some(NOW - 60_000), ..rec() };
        // Not launched yet: waiting, never running (Astra review 2026-11-14).
        assert_eq!(classify(&r, Liveness::Unknown, NOW).state, DispatchState::Queued);
        let r = RunRecord { launched: false, started_ms: Some(NOW - 60 * 60_000), ..rec() };
        assert_eq!(classify(&r, Liveness::Unknown, NOW).state, DispatchState::Lost);
    }

    #[test]
    fn parse_detach_run_folder_and_scan() {
        let d = TempDir::new("detach");
        let run = "state/detach/ds-worker/20261024T133505-d99ad9";
        d.write(&format!("{run}/prompt.md"), "# 로그 대조 작업\n본문");
        let prompt = d.path().join(run).join("prompt.md");
        d.write(
            &format!("{run}/cmd.json"),
            &serde_json::json!({"argv": ["python", "ds_worker.py", "--provider", "river2", "--model", "flash", "--effort", "xhigh", "--file", prompt.to_string_lossy()], "cwd": "C:\\work\\game", "waiter_pid": 7}).to_string(),
        );
        d.write(&format!("{run}/status.json"), r#"{"runner_pid": 100, "child_pid": 101, "state": "running", "exit": null, "started_at": "2026-10-24T13:35:15.568873+09:00"}"#);
        let rec = parse_detach("ds-worker", &d.path().join(run));
        assert_eq!(rec.provider.as_deref(), Some("river2"));
        assert_eq!(rec.task.as_deref(), Some("로그 대조 작업"));
        assert_eq!(rec.pids, vec![101, 100]);
        let (lane, dest) = destination(&rec);
        assert_eq!(lane, Lane::DeepseekWorker);
        assert_eq!(dest.label, "River 2");

        let start = rec.started_ms.unwrap();
        let mut scanner = HarnessScanner::new(d.path().to_path_buf());
        let now = crate::time::now_ms();
        // Worker alive (created before start) → running.
        let alive = FakeProbe::default().with(101, Proc::Alive { created_ms: start - 1_000 });
        assert_eq!(scanner.scan(now, &alive, &HashMap::new())[0].state, DispatchState::Running);
        // Force-killed: pid gone, no exit file → lost.
        assert_eq!(scanner.scan(now, &FakeProbe::default(), &HashMap::new())[0].state, DispatchState::Lost);
        // PID reused by a newer process → still lost.
        let reused = FakeProbe::default().with(101, Proc::Alive { created_ms: start + 3_600_000 });
        assert_eq!(scanner.scan(now, &reused, &HashMap::new())[0].state, DispatchState::Lost);
        // Exit file written with quota words in err.log → quota stop.
        d.write(&format!("{run}/err.log"), "provider river2: 402 insufficient balance");
        d.write(&format!("{run}/exit.txt"), "1");
        assert_eq!(scanner.scan(now, &alive, &HashMap::new())[0].state, DispatchState::QuotaStopped);
    }

    #[test]
    fn deepseek_provider_fallback_and_verdict() {
        let picks = "[크레딧 바닥] 앤트로픽 크레딧 남은 추정 $0.00\n  → 1017 max(제공처 자동 Coral→River)로 넘긴다.\n[자동 선택] coral(잔액 $0.25 < 하한 $0.50) → river(선택)\n[bind] 호출 x";
        assert_eq!(ds_picks(picks), Some(("coral".into(), Some("river".into()))));
        // A balance running out mid-run picks again: the newest pick is the one working.
        let again = format!("{picks}\n[자동 선택] river(잔액 $0.10 < 하한 $0.50) → river2(선택)");
        assert_eq!(ds_picks(&again), Some(("coral".into(), Some("river2".into()))));
        assert_eq!(ds_picks("[자동 선택] coral(잔액 부족) → river(잔액 부족)"), Some(("coral".into(), None)));
        assert_eq!(ds_picks("no picks"), None);
        assert_eq!(ds_verdict("--- 영수증 ---\n판정 F-DENIED · exit 8 — 도구 거부 1건 — 성공으로 세지 않는다"), Some(("F-DENIED".into(), Some("도구 거부 1건".into()))));

        // The run as the worker leaves it: no --provider, picked River after Coral, a tool denied.
        let d = TempDir::new("ds-pick");
        let run = "state/detach/ds-worker/r1";
        d.write(&format!("{run}/cmd.json"), &serde_json::json!({"argv": ["python", "ds_worker.py", "--cwd", "C:/scratch/x", "--model", "sonnet"], "cwd": "C:\\work\\proj", "waiter_pid": 7}).to_string());
        d.write(&format!("{run}/err.log"), &format!("{picks}\n--- 영수증 ---\n판정 F-DENIED · exit 8 — 도구 거부 1건 — 성공으로 세지 않는다\n추정 실비용 $0.0261"));
        d.write(&format!("{run}/exit.txt"), "8");
        let rec = parse_detach("ds-worker", &d.path().join(run));
        assert_eq!((rec.provider.as_deref(), rec.cwd.as_deref(), rec.waiter_pid), (Some("river"), Some("C:\\work\\proj"), Some(7)));
        let disp = to_dispatch(&rec, &classify(&rec, Liveness::Dead, crate::time::now_ms()));
        assert_eq!((disp.dest.key.as_str(), disp.dest.label.as_str()), ("ds:river", "River"));
        assert_eq!(disp.rerouted_from.as_deref(), Some("ds:coral"));
        assert_eq!((disp.state, disp.reason.as_deref()), (DispatchState::Failed, Some("도구 거부 1건")), "picking past a low balance is not a balance stop");
        // A real balance stop still reads as one.
        d.write(&format!("{run}/err.log"), &format!("{picks}\n판정 F-BUDGET · exit 3 — river 잔액 $0.00"));
        let rec = parse_detach("ds-worker", &d.path().join(run));
        assert_eq!(classify(&rec, Liveness::Dead, crate::time::now_ms()).state, DispatchState::QuotaStopped);
    }

    #[test]
    fn calling_session_found_through_the_waiter_and_kept() {
        let d = TempDir::new("owner");
        let now = crate::time::now_ms();
        let run = "state/detach/pro-review/r1";
        // A run from before detach_run.py recorded the session (no session_id in cmd.json).
        d.write(&format!("{run}/cmd.json"), &serde_json::json!({"argv": ["python", "pro_review.py", "--model", "gpt-6-pro"], "cwd": "C:\\shared", "waiter_pid": 30}).to_string());
        d.write(&format!("{run}/status.json"), &serde_json::json!({"state": "running", "child_pid": 31, "started_at": crate::time::tests_support::iso(now - 10_000)}).to_string());
        let mut probe = FakeProbe::default().with(30, Proc::Alive { created_ms: now - 20_000 }).with(31, Proc::Alive { created_ms: now - 9_000 });
        // waiter → bash → claude session (pid 10); two sessions share C:\shared.
        probe.parents = HashMap::from([(30, 20), (20, 10), (10, 1)]);
        let owners = HashMap::from([(10, "sess-b".to_string()), (11, "sess-a".to_string())]);
        let mut scanner = HarnessScanner::new(d.path().to_path_buf());
        assert_eq!(scanner.scan(now, &probe, &owners)[0].from_lead.as_deref(), Some("sess-b"));
        // The waiter is gone and the session list moved on: the link found earlier stays.
        assert_eq!(scanner.scan(now, &FakeProbe::default(), &HashMap::new())[0].from_lead.as_deref(), Some("sess-b"));
        // Recorded runs name their session outright.
        let rec_run = "state/detach/ds-worker/r2";
        d.write(&format!("{rec_run}/cmd.json"), &serde_json::json!({"argv": ["python", "ds_worker.py"], "cwd": "C:\\shared", "waiter_pid": 40, "session_id": "sess-c"}).to_string());
        assert_eq!(parse_detach("ds-worker", &d.path().join(rec_run)).session_id.as_deref(), Some("sess-c"));
    }

    #[test]
    fn corrupt_status_falls_back_to_liveness() {
        let d = TempDir::new("corrupt");
        let run = "state/detach/agy-worker/r1";
        d.write(&format!("{run}/cmd.json"), r#"{"argv": ["python", "agy_worker.py", "--model", "gemini-4-argon-high", "--task", "랜딩 시안"], "cwd": "C:\\w"}"#);
        d.write(&format!("{run}/status.json"), r#"{"runner_pid": 5, "sta"#);
        let rec = parse_detach("agy-worker", &d.path().join(run));
        assert!(rec.status_corrupt);
        let mut scanner = HarnessScanner::new(d.path().to_path_buf());
        let out = scanner.scan(crate::time::now_ms(), &FakeProbe::default(), &HashMap::new());
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].dest.label, "Gemini 4 Argon high");
        // Fresh files and no pid to check: running until it has been quiet too long.
        assert_eq!(out[0].state, DispatchState::Running);
    }

    #[test]
    fn operation_with_heartbeat() {
        let d = TempDir::new("op");
        let op = "operations/op-20261024T150901+0900-13bbf52c";
        d.write(&format!("{op}/operation.json"), r#"{"operation_id": "op-1", "created_at": "2026-10-24T15:09:01+09:00", "owner_before": "sess-a", "workdir": "C:\\w", "goal": "함선 GLB 마감", "run_identity": {"source_exact_session_id": "sess-b"}}"#);
        let hb = chrono_like(crate::time::now_ms() - 20_000);
        d.write(&format!("{op}/native/launcher-out.txt.status.json"), &format!(r#"{{"state": "running", "codex_pid": 77, "supervisor_pid": 78, "heartbeat": "{hb}", "exit": null}}"#));
        d.write(&format!("{op}/native/launcher-out.txt.args.json"), r#"{"Model": "gpt-6.1-sol", "Effort": "xhigh", "OwnerSession": "sess-c"}"#);
        let mut scanner = HarnessScanner::new(d.path().to_path_buf());
        let out = scanner.scan(crate::time::now_ms(), &FakeProbe::default(), &HashMap::new());
        assert_eq!(out[0].state, DispatchState::Running, "fresh heartbeat keeps it running");
        assert_eq!(out[0].from_lead.as_deref(), Some("sess-c"));
        assert_eq!(out[0].dest.label, "Codex · GPT-6.1 Sol");
        // The launcher's own "pid-<n>" is not a session: the operation's source session stands.
        d.write(&format!("{op}/native/launcher-out.txt.args.json"), r#"{"Model": "gpt-6-astra", "OwnerSession": "pid-64372"}"#);
        let out = scanner.scan(crate::time::now_ms(), &FakeProbe::default(), &HashMap::new());
        assert_eq!(out[0].from_lead.as_deref(), Some("sess-b"));
    }

    /// The codex-worker 2.3 layout, copied from real operation folders of 2026-11-14 (times moved
    /// to now). Before this, none of these files were read: every one of them showed as
    /// 「시작 준비 중」 running for 10 minutes and then vanished, cancels included.
    #[test]
    fn codex_worker_2_operations_from_real_folders() {
        let d = TempDir::new("op2");
        let now = crate::time::now_ms();
        let at = |ago_ms: i64| chrono_like(now - ago_ms);
        let ident = r#""run_identity": {"job_id": "operator_bind_required", "launcher_pid": "operator_bind_required", "source_exact_session_id": "claude-code-session", "target_exact_session_id": "operator_bind_required"}, "owner_before": "claude-code-session""#;
        let op = |name: &str, status: Option<String>| {
            let dir = format!("operations/{name}");
            d.write(&format!("{dir}/operation.json"), &format!(r#"{{"operation_id": "{name}", "created_at": "{}", "lane": "WORKER", "goal": "빌드 결과를 이어 고친다.", "workdir": "D:\\GAME\\빌드", {ident}}}"#, at(120_000)));
            d.write(&format!("{dir}/native/spec.json"), r#"{"model": "gpt-6.1-sol", "effort": "max", "workdir": "D:\\GAME\\54_UNI\\빌드", "source_session": "claude-code-session", "implementation": "codex-worker-rs 2.3.0"}"#);
            if let Some(s) = status {
                d.write(&format!("{dir}/native/status.json"), &s);
            }
        };
        let queued = |sup: u32, hb: i64| format!(r#"{{"attempts": 0, "effort": "max", "heartbeat": "{}", "model": "gpt-6.1-sol", "queue_reason": "메모리 예산 대기", "started_at": "{}", "state": "queued", "supervisor_pid": {sup}, "thread_id": null}}"#, at(hb), at(300_000));
        op("op-q-live", Some(queued(16016, 5_000)));
        op("op-q-dead", Some(queued(16017, 600_000)));
        op("op-run", Some(format!(r#"{{"attempts": 1, "codex_pid": 25108, "effort": "max", "events": 14, "heartbeat": "{}", "model": "gpt-6.1-sol", "started_at": "{}", "state": "running", "supervisor_pid": 15168, "thread_id": "01a1da14"}}"#, at(20_000), at(200_000))));
        op("op-cancel", Some(format!(r#"{{"codex_pid": 80136, "exit": 65, "failure_code": "F-CANCELLED", "heartbeat": "{}", "result": "cancelled", "started_at": "{}", "state": "terminal", "supervisor_pid": 43872}}"#, at(240_000), at(500_000))));
        op("op-done", Some(format!(r#"{{"codex_pid": 45568, "exit": 0, "failure_code": null, "heartbeat": "{}", "result": "complete", "started_at": "{}", "state": "terminal", "supervisor_pid": 28376}}"#, at(240_000), at(500_000))));
        op("op-partial", Some(format!(r#"{{"codex_pid": 34572, "exit": 65, "failure_code": "F-VERIFY", "heartbeat": "{}", "result": "partial", "started_at": "{}", "state": "terminal", "supervisor_pid": 46388}}"#, at(240_000), at(500_000))));
        op("op-limit", Some(format!(r#"{{"exit": 65, "failure_code": "F-LIMIT", "heartbeat": "{}", "result": "failed", "state": "terminal"}}"#, at(240_000))));
        // Prepared, the supervisor not started yet: no status file.
        op("op-prep", None);
        let probe = FakeProbe::default()
            .with(16016, Proc::Alive { created_ms: now - 300_000 })
            .with(15168, Proc::Alive { created_ms: now - 200_000 })
            .with(25108, Proc::Alive { created_ms: now - 195_000 });
        let mut scanner = HarnessScanner::new(d.path().to_path_buf());
        let out = scanner.scan(now, &probe, &HashMap::new());
        let by = |id: &str| out.iter().find(|x| x.id == id).unwrap_or_else(|| panic!("{id} missing"));
        assert_eq!((by("op-q-live").state, by("op-q-live").reason.as_deref()), (DispatchState::Queued, Some("차례 기다리는 중")));
        assert!(!by("op-q-live").state.is_terminal());
        assert_eq!(by("op-q-dead").state, DispatchState::Lost, "queued, supervisor gone, heartbeat stale");
        assert_eq!(by("op-run").state, DispatchState::Running);
        assert_eq!((by("op-cancel").state, by("op-cancel").reason.as_deref()), (DispatchState::Lost, Some("취소됨")));
        assert!(by("op-cancel").ended_at.is_some());
        assert_eq!(by("op-done").state, DispatchState::Done);
        assert_eq!((by("op-partial").state, by("op-partial").reason.as_deref()), (DispatchState::Failed, Some("일부만 끝남 · F-VERIFY")));
        assert_eq!(by("op-limit").state, DispatchState::QuotaStopped);
        // stderr talking about limits does not turn a F-VERIFY into a quota stop.
        d.write("operations/op-partial/native/stderr.txt", "codex: You've hit your usage limit (quoted from the task text)\n");
        let out3 = scanner.scan(now, &probe, &HashMap::new());
        assert_eq!(out3.iter().find(|x| x.id == "op-partial").unwrap().state, DispatchState::Failed);
        // Prepared but not launched: waiting, not counted as running.
        assert_eq!((by("op-prep").state, by("op-prep").reason.as_deref()), (DispatchState::Queued, Some("시작 준비 중")));
        // A run that waited in the queue counts its clock from codex's start, not from queueing.
        assert_eq!(by("op-run").started_at, now - 195_000);
        // The status file caught half-written keeps the last good reading.
        d.write("operations/op-q-live/native/status.json", r#"{"state": "queu"#);
        let out2 = scanner.scan(now, &probe, &HashMap::new());
        assert_eq!(out2.iter().find(|x| x.id == "op-q-live").unwrap().state, DispatchState::Queued);
        // Both pids confirmed gone while the heartbeat is still fresh: gone, not running.
        d.write("operations/op-dead/operation.json", &format!(r#"{{"operation_id": "op-dead", "created_at": "{}", {ident}}}"#, at(120_000)));
        d.write("operations/op-dead/native/status.json", &format!(r#"{{"state": "running", "codex_pid": 31, "supervisor_pid": 32, "heartbeat": "{}", "started_at": "{}"}}"#, at(10_000), at(100_000)));
        let out2 = scanner.scan(now, &probe, &HashMap::new());
        assert_eq!(out2.iter().find(|x| x.id == "op-dead").unwrap().state, DispatchState::Lost);
        // Model and folder come from spec.json; the placeholder session names nobody.
        assert_eq!(by("op-run").dest.label, "Codex · GPT-6.1 Sol");
        assert_eq!(by("op-run").effort.as_deref(), Some("max"));
        assert_eq!(by("op-run").origin_cwd.as_deref(), Some("D:\\GAME\\54_UNI\\빌드"));
        assert!(out.iter().all(|x| x.from_lead.is_none()), "claude-code-session is not a session id");
        // The run ends: the new status is read (its file signature changed).
        d.write("operations/op-run/native/status.json", &format!(r#"{{"exit": 65, "failure_code": "F-CANCELLED", "heartbeat": "{}", "result": "cancelled", "state": "terminal", "supervisor_pid": 15168}}"#, at(1_000)));
        let out = scanner.scan(now, &probe, &HashMap::new());
        assert_eq!(out.iter().find(|x| x.id == "op-run").unwrap().state, DispatchState::Lost);
        // The running worker dies without writing an end: lost once its heartbeat is stale.
        let dead = FakeProbe::default();
        d.write("operations/op-q-live/native/status.json", &format!(r#"{{"state": "running", "codex_pid": 1, "supervisor_pid": 2, "heartbeat": "{}", "started_at": "{}"}}"#, at(HEARTBEAT_STALE_MS + 60_000), at(300_000)));
        let out = scanner.scan(now, &dead, &HashMap::new());
        assert_eq!(out.iter().find(|x| x.id == "op-q-live").unwrap().state, DispatchState::Lost);
        // The folder listing is kept between scans, but a new operation folder changes the
        // parent's time and shows on the very next scan.
        std::thread::sleep(std::time::Duration::from_millis(20));
        op("op-new", Some(queued(16016, 1_000)));
        let out = scanner.scan(now, &probe, &HashMap::new());
        assert_eq!(out.iter().find(|x| x.id == "op-new").map(|x| x.state), Some(DispatchState::Queued));
    }

    #[test]
    fn scans_remote_oldlap_cos_receipts_and_extracts_antigravity_session() {
        let d = TempDir::new("harness-remote-cos");
        let now = crate::time::now_ms();
        let agy_id = "6dc47eec-6f3b-4cad-a7a2-72f352e5937f";
        d.write(
            "work/pro-review-remote/20261203T212000-aaaaaaaa/receipt.json",
            &serde_json::json!({
                "runId": "20261203T212000-aaaaaaaa",
                "node": "oldlap",
                "command": "ask",
                "state": "running",
                "effort": "xhigh",
                "model": null,
                "localWorkdir": format!(r"C:\Users\me\.gemini\antigravity\brain\{agy_id}\scratch\repo"),
                "outPath": format!(r"C:\Users\me\.gemini\antigravity\brain\{agy_id}\scratch\out.md"),
                "updatedAtMs": now - 10_000
            })
            .to_string(),
        );
        d.write(
            "work/pro-review-remote/20261203T212200-bbbbbbbb/receipt.json",
            &serde_json::json!({
                "runId": "20261203T212200-bbbbbbbb",
                "node": "oldlap",
                "command": "ask",
                "state": "running",
                "effort": "pro",
                "model": null,
                "localWorkdir": r"C:\dev\axq-chokepoint",
                "outPath": r"C:\dev\axq-chokepoint\out\mission17.md",
                "updatedAtMs": now - 5_000
            })
            .to_string(),
        );
        d.write(
            "work/pro-review-remote/20261203T211000-cccccccc/receipt.json",
            &serde_json::json!({
                "runId": "20261203T211000-cccccccc",
                "node": "oldlap",
                "command": "ask",
                "state": "running",
                "effort": "xhigh",
                "localWorkdir": r"C:\dev\stale",
                "updatedAtMs": now - REMOTE_ASK_STALE_MS - 60_000
            })
            .to_string(),
        );
        d.write(
            "work/pro-review-remote/20261203T211500-dddddddd/receipt.json",
            &serde_json::json!({
                "runId": "20261203T211500-dddddddd",
                "node": "oldlap",
                "command": "ask",
                "state": "done",
                "effort": "xhigh",
                "exitCode": 0,
                "localWorkdir": r"C:\dev\done",
                "updatedAtMs": now - 60_000
            })
            .to_string(),
        );
        d.write("work/pro-review-remote/by-job/ignored.json", "{}");

        let mut scanner = HarnessScanner::new(d.path().to_path_buf());
        let scan = scanner.scan_ext(now, &FakeProbe::default(), &HashMap::new());
        let by = |id: &str| scan.dispatches.iter().find(|x| x.id == id).unwrap_or_else(|| panic!("{id} missing"));

        let a = by("cos-remote/20261203T212000-aaaaaaaa");
        assert_eq!(a.state, DispatchState::Running);
        assert_eq!(a.from_lead.as_deref(), Some(agy_id));
        assert_eq!(a.dest.label, "GPT-6.2 Sol · oldlap");
        assert_eq!(a.dest.key, "cos:oldlap:gpt-6-2-thinking");

        let b = by("cos-remote/20261203T212200-bbbbbbbb");
        assert_eq!(b.state, DispatchState::Running);
        assert_eq!(b.dest.label, "GPT-6 Pro · oldlap");
        assert!(b.dest.key.contains("pro"));
        assert_eq!(b.task.as_deref(), Some("mission17"));
        assert_eq!(scan.out_paths.get(&b.id).map(String::as_str), Some("c:\\dev\\axq-chokepoint\\out\\mission17.md"));

        assert_eq!(by("cos-remote/20261203T211000-cccccccc").state, DispatchState::Lost);
        assert_eq!(by("cos-remote/20261203T211500-dddddddd").state, DispatchState::Done);

        // COS P1 #7: a transiently corrupt receipt must preserve the prior good record AND its old
        // cached stamp so the next scan retries instead of poisoning the cache.
        let run_dir = d.path().join("work/pro-review-remote/20261203T212000-aaaaaaaa");
        let old_sig = scanner.cache.get(&run_dir).map(|(s, _)| s.clone()).expect("cached");
        d.write("work/pro-review-remote/20261203T212000-aaaaaaaa/receipt.json", r#"{"state": "done", "trun"#);
        let mid = scanner.scan_ext(now + 1_000, &FakeProbe::default(), &HashMap::new());
        assert_eq!(mid.dispatches.iter().find(|x| x.id == "cos-remote/20261203T212000-aaaaaaaa").unwrap().state, DispatchState::Running);
        assert_eq!(scanner.cache.get(&run_dir).map(|(s, _)| s.clone()), Some(old_sig), "corrupt read must not overwrite cached stamp");
        d.write(
            "work/pro-review-remote/20261203T212000-aaaaaaaa/receipt.json",
            &serde_json::json!({
                "runId": "20261203T212000-aaaaaaaa",
                "node": "oldlap",
                "command": "ask",
                "state": "done",
                "exitCode": 0,
                "updatedAtMs": now + 2_000
            })
            .to_string(),
        );
        let after = scanner.scan_ext(now + 2_000, &FakeProbe::default(), &HashMap::new());
        assert_eq!(after.dispatches.iter().find(|x| x.id == "cos-remote/20261203T212000-aaaaaaaa").unwrap().state, DispatchState::Done);
    }

    /// UTC ISO stamp for a ms time, enough for tests.
    fn chrono_like(ms: i64) -> String {
        let secs = ms.div_euclid(1000);
        let days = secs.div_euclid(86_400);
        let rem = secs.rem_euclid(86_400);
        let (y, m, d) = civil_from_days(days);
        format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
    }

    fn civil_from_days(z: i64) -> (i64, u32, u32) {
        let z = z + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let y = yoe + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
        let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
        (if m <= 2 { y + 1 } else { y }, m, d)
    }
}
