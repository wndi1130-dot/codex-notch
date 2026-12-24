//! Antigravity (Gemini desktop/IDE) sessions, subagents, and `/swarm` workers.
//!
//! Sources (all read-only, zero network, zero credentials):
//! - `~/.gemini/antigravity/conversation_summaries.db` (SQLite WAL, read via Windows' built-in
//!   `winsqlite3.dll` with `SQLITE_OPEN_READONLY` and a 50 ms busy timeout, gated by DB+WAL stamps).
//! - `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` (tailed incrementally
//!   for model, current activity, steps, `ask_question` input waits, background tasks, quota errors,
//!   and exact per-step worker launch refs).
//! - `~/.gemini/antigravity/annotations/<id>.pbtxt` (title fallback and `archived:true` flag).
//!
//! Liveness rule: `CASCADE_RUN_STATUS_RUNNING` is trusted only while `Antigravity.exe` is alive,
//! records are not silent, and the session was not already marked `Vanished` at the same progress
//! stamp across an app crash/restart. CLI trajectories (`source != ""`) are filtered in SQL.

use crate::claude::{creates_cw_job, cw_job_ids, program_of, CwLaunch};
use crate::files::{self, JsonlTail, Stamp};
use crate::gemini::resets_in_ms;
use crate::probe::AppLiveness;
use crate::state::*;
use crate::text::{basename, file_uri_to_path, looks_like_quota, norm_path, pretty_model, short};
use crate::time::{format_utc_sql, parse_iso_ms};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};

/// Inactive Antigravity sessions stay visible this long after their last update.
pub const VISIBLE_MS: i64 = 45 * 60_000;
/// A session marked RUNNING with no activity or valid background task for this long is silent.
pub const SILENT_MS: i64 = 20 * 60_000;
/// Active background task / `not_fully_idle` evidence expires if completely quiet this long.
pub const BG_ACTIVE_MS: i64 = 30 * 60_000;
/// Minimum interval between DB queries when DB+WAL file stamps have not changed.
const DB_RESCAN_MS: i64 = 3_000;
/// Maximum time to keep prior DB snapshot across transient SQLITE_BUSY contention before failing closed.
const DB_BUSY_GRACE_MS: i64 = 10_000;
const FIRST_WINDOW: u64 = 768 * 1024;
const MAX_REFS: usize = 200;
const MAX_DB_ROWS: usize = 128;

const BUILTIN_SUBAGENTS: &[&str] = &["research", "browser", "self", "image-generator"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgySummary {
    pub conversation_id: String,
    pub title: String,
    pub preview: String,
    pub status: String,
    pub source: String,
    pub agent_name: String,
    pub parent_conversation_id: String,
    pub nesting_depth: i64,
    pub not_fully_idle: bool,
    pub killed: bool,
    pub step_count: i64,
    pub last_modified_ms: i64,
    pub last_user_input_ms: Option<i64>,
    pub cwd: Option<String>,
}

/// Reference extracted from an Antigravity conversation's worker-launch tool call that identifies
/// an external worker dispatch (codex-worker op, remote/local COS run, or `--out` output path).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgyRefKey {
    OpId(String),
    RunId(String),
    OutPath(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgyWorkerRef {
    pub session_id: String,
    pub key: AgyRefKey,
    pub at_ms: i64,
}

#[derive(Debug, Clone, Default)]
pub struct AntigravityScan {
    pub leads: Vec<Lead>,
    pub dispatches: Vec<Dispatch>,
    pub cw_launches: Vec<CwLaunch>,
    pub worker_refs: Vec<AgyWorkerRef>,
}

/// Decodes an Antigravity `tool_calls[].args` value, which is often a JSON-encoded string literal
/// inside the JSON string (e.g. `"\"C:\\\\foo\\\\bar.rs\""`).
pub fn unquote_arg(v: &Value) -> Option<String> {
    let s = v.as_str()?;
    let trimmed = s.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        if let Ok(inner) = serde_json::from_str::<String>(trimmed) {
            return Some(inner);
        }
    }
    Some(s.to_string())
}

/// Extracts `op-YYYYMMDDTHHMMSS±HHMM-xxxxxxxx` operation IDs in order without duplicates.
pub fn extract_op_ids(text: &str) -> Vec<String> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    // Length: "op-"(3) + YYYYMMDD(8) + "T"(1) + HHMMSS(6) + [+-]HHMM(5) + "-"(1) + hex(8) = 32
    while i + 32 <= b.len() {
        if &b[i..i + 3] == b"op-" {
            let w = &b[i..i + 32];
            let digits = |r: std::ops::Range<usize>| w[r].iter().all(u8::is_ascii_digit);
            let ok = digits(3..11)
                && w[11] == b'T'
                && digits(12..18)
                && (w[18] == b'+' || w[18] == b'-')
                && digits(19..23)
                && w[23] == b'-'
                && w[24..32].iter().all(u8::is_ascii_hexdigit);
            let edge = (i == 0 || !b[i - 1].is_ascii_alphanumeric())
                && b.get(i + 32).is_none_or(|c| !c.is_ascii_alphanumeric());
            if ok && edge {
                let id = String::from_utf8_lossy(w).into_owned();
                if !out.contains(&id) {
                    out.push(id);
                }
                i += 32;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// Extracts `YYYYMMDDTHHMMSS-<6..8 hex>` detach / remote COS run IDs in order without duplicates.
pub fn extract_run_ids(text: &str) -> Vec<String> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i + 22 <= b.len() {
        if b[i] == b'2' && b[i + 1] == b'0' && b[i + 8] == b'T' && b[i + 15] == b'-' {
            let digits = |r: std::ops::Range<usize>| b[r].iter().all(u8::is_ascii_digit);
            if digits(i..i + 8) && digits(i + 9..i + 15) {
                let mut end = i + 16;
                while end < b.len() && end - (i + 16) < 8 && b[end].is_ascii_hexdigit() && !b[end].is_ascii_uppercase() {
                    end += 1;
                }
                let hex_len = end - (i + 16);
                let edge_l = i == 0 || (!b[i - 1].is_ascii_alphanumeric() && b[i - 1] != b'-');
                let edge_r = b.get(end).is_none_or(|c| !c.is_ascii_alphanumeric());
                if (hex_len == 6 || hex_len == 8) && edge_l && edge_r {
                    let id = String::from_utf8_lossy(&b[i..end]).into_owned();
                    if !out.contains(&id) {
                        out.push(id);
                    }
                    i = end;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

/// Tokenizes one shell segment into unquoted words while preserving quoted arguments as single tokens.
fn shell_tokens(seg: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut chars = seg.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) if c == q => quote = None,
            Some('"') if c == '\\' => {
                if let Some(&n) = chars.peek() {
                    if n == '"' || n == '\\' {
                        cur.push(n);
                        chars.next();
                    } else {
                        cur.push(c);
                    }
                }
            }
            Some(_) => cur.push(c),
            None if c == '"' || c == '\'' => quote = Some(c),
            None if c == '`' => {
                // PowerShell line-continuation backtick.
                if chars.peek() == Some(&'\r') || chars.peek() == Some(&'\n') {
                    chars.next();
                }
            }
            None if c.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            None => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Executable stem of a command token (`"C:\...\cos-worker.exe"` → `"cos-worker"`).
fn exe_stem(tok: &str) -> String {
    let b = basename(tok).to_ascii_lowercase();
    for ext in [".exe", ".py", ".mjs", ".js", ".ps1", ".cmd", ".bat"] {
        if let Some(s) = b.strip_suffix(ext) {
            return s.to_string();
        }
    }
    b
}

/// Only use literal paths passed to an actual invocation. Do not evaluate shell expressions.
fn launch_paths(cmd: &str) -> Vec<String> {
    let mut vars = HashMap::<String, String>::new();
    let mut paths = Vec::new();
    let joined = cmd.replace("\x60\r\n", " ").replace("\x60\n", " ");
    for raw in joined.split([';', '\n']).flat_map(|line| line.split("&&")) {
        let mut segment = raw.trim();
        if let Some((left, right)) = segment.split_once('=') {
            let key = left.trim();
            if key.starts_with('$') && key[1..].chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                let name = key.to_ascii_lowercase();
                vars.remove(&name);
                let rhs = shell_tokens(right.trim());
                // An environment prefix is enough to identify a literal worker filename.
                // Never resolve it or treat the prefix as a concrete input/output path.
                if rhs.len() == 1 && !rhs[0].contains(['(', ')', '\x60'])
                    && (!rhs[0].contains('$') || rhs[0].to_ascii_lowercase().starts_with("$env:"))
                {
                    vars.insert(name, rhs[0].clone());
                    continue;
                }
                segment = right.trim();
            }
        }
        let mut tokens = shell_tokens(segment);
        if tokens.is_empty() || tokens.iter().any(|s| s.eq_ignore_ascii_case("--dry-run")) {
            continue;
        }
        for word in &mut tokens {
            if let Some(literal) = vars.get(&word.to_ascii_lowercase()) {
                *word = literal.clone();
            }
        }
        let mut i = usize::from(tokens[0] == "&");
        let Some(first) = tokens.get(i) else { continue };
        let mut program = exe_stem(first);
        if matches!(program.as_str(), "python" | "python3" | "py" | "node") {
            i += 1;
            while let Some(t) = tokens.get(i) {
                match t.as_str() {
                    "-X" => i += 2,
                    "-u" | "-B" | "-3" => i += 1,
                    _ => break,
                }
            }
            let Some(script) = tokens.get(i) else { continue };
            program = exe_stem(script);
        }
        let args = &tokens[i + 1..];
        let (flag, namespace) = match program.as_str() {
            "ds-worker" | "ds_worker" => ("--file", "ds-file:"),
            "cos-worker" | "cos_worker" | "pro_review"
                if args.first().is_some_and(|s| matches!(s.as_str(), "ask" | "send" | "bundle")) => ("--out", ""),
            "gemini-lane" if args.first().is_some_and(|s| s == "ais") && args.get(1).is_some_and(|s| s == "ask") => ("--out", "ais-out:"),
            "aistudio_web" if args.first().is_some_and(|s| s == "ask") => ("--out", "ais-out:"),
            _ => continue,
        };
        let argument = |flag: &str| args.iter().enumerate().find_map(|(idx, s)| {
            if s == flag { args.get(idx + 1).map(String::as_str) } else { s.strip_prefix(flag)?.strip_prefix('=') }
        });
        if namespace == "ais-out:" {
            if let Some(file) = argument("--text").and_then(|v| v.strip_prefix('@'))
                .filter(|s| !s.contains('$') && Path::new(s).is_absolute())
            {
                paths.push(format!("ais-in:{}",norm_path(file)));
            }
        }
        if let Some(value) = argument(flag).filter(|s| !s.contains('$') && Path::new(s).is_absolute()) {
            paths.push(format!("{namespace}{}", norm_path(value)));
        }
    }
    paths
}

fn segment_launches_worker(seg: &str) -> Option<&'static str> {
    let toks = shell_tokens(seg);
    if toks.is_empty() {
        return None;
    }
    let mut idx = 0;
    // Skip leading PowerShell call operator `&`, variable assignments, and harmless prefixes.
    while idx < toks.len() {
        let t = toks[idx].as_str();
        if t == "&" {
            idx += 1;
            continue;
        }
        let is_assign = (t.starts_with('$') && t.contains('='))
            || (!t.starts_with('-') && t.contains('=') && t.split('=').next().is_some_and(|k| !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')));
        if is_assign {
            idx += 1;
            continue;
        }
        break;
    }
    let head = toks.get(idx)?;
    let mut prog = exe_stem(head);
    let mut arg_start = idx + 1;
    // Handle `python <script.py> <subcmd>` / `node <script.mjs> <subcmd>` / `pwsh -File <script>`.
    if matches!(prog.as_str(), "python" | "python3" | "py" | "node" | "powershell" | "pwsh") {
        let mut script_tok = None;
        let mut i = arg_start;
        while i < toks.len() {
            let a = toks[i].as_str();
            if a == "-c" || a == "-e" || a == "-Command" || a == "-EncodedCommand" {
                return None;
            }
            if a.eq_ignore_ascii_case("-File") {
                if let Some(next) = toks.get(i + 1) {
                    script_tok = Some((exe_stem(next), i + 2));
                }
                break;
            }
            if !a.starts_with('-') {
                script_tok = Some((exe_stem(a), i + 1));
                break;
            }
            i += 1;
        }
        let (s_prog, next_idx) = script_tok?;
        prog = s_prog;
        arg_start = next_idx;
    }
    // Check subcommand among positional tokens (skipping `--flag value` pairs or `--flag` switches).
    let rest = &toks[arg_start..];
    let has_sub = |allowed: &[&str]| rest.iter().any(|a| allowed.iter().any(|w| a.eq_ignore_ascii_case(w)));
    match prog.as_str() {
        "cos-worker" | "cos_worker" | "pro_review" if has_sub(&["ask", "send", "bundle"]) => Some("cos"),
        "codex-worker" | "codex_worker" | "codex-consult" | "codex_consult"
            if has_sub(&["run", "work", "ask", "dispatch", "start"]) =>
        {
            Some("codex")
        }
        "ds-worker" | "ds_worker" | "agy-worker" | "agy_worker" if has_sub(&["work", "run", "ask", "consult"]) => Some("worker"),
        "gemini_web" | "gemini-web" if has_sub(&["ask", "send"]) => Some("gemini"),
        // PowerShell variable invocation like `& $CW ask --node oldlap ...`: accept only when the
        // command string itself assigns `$CW`/`$W` to a known worker script/exe earlier in the command.
        _ => None,
    }
}

/// True when a shell command actually executes an external worker launcher (not read-only commands
/// like `rg "cos-worker ask" docs`, `ls`, or `python -c` log inspection).
pub fn is_worker_launch_cmd(cmd: &str) -> bool {
    // Join PowerShell backtick line continuations before splitting on newlines/semicolons.
    let joined = cmd.replace("`\r\n", " ").replace("`\n", " ");
    let mut cos_var_defined = false;
    for seg in joined.split([';', '\n']) {
        for sub in seg.split("&&") {
            let trimmed = sub.trim();
            if trimmed.is_empty() || trimmed.split_whitespace().any(|s| s.eq_ignore_ascii_case("--dry-run")) {
                continue;
            }
            let lower = trimmed.to_ascii_lowercase();
            if (lower.starts_with("$cw") || lower.starts_with("$w"))
                && lower.contains('=')
                && (lower.contains("cos-worker") || lower.contains("cos_worker") || lower.contains("pro_review"))
            {
                cos_var_defined = true;
                continue;
            }
            if segment_launches_worker(trimmed).is_some() {
                return true;
            }
            if cos_var_defined {
                let toks = shell_tokens(trimmed);
                let after_amp = if toks.first().map(String::as_str) == Some("&") { &toks[1..] } else { &toks[..] };
                if let Some(first) = after_amp.first() {
                    if (first.eq_ignore_ascii_case("$cw") || first.eq_ignore_ascii_case("$w"))
                        && after_amp[1..].iter().any(|a| matches!(a.to_ascii_lowercase().as_str(), "ask" | "send" | "bundle"))
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Extracts `--out <path>` target from a shell command line (used to link remote `cos-worker` runs
/// before they finish printing their runId to the transcript).
pub fn extract_out_path_arg(cmd: &str) -> Option<String> {
    let joined = cmd.replace("`\r\n", " ").replace("`\n", " ");
    let toks = shell_tokens(&joined);
    for (i, t) in toks.iter().enumerate() {
        let val = if t == "--out" {
            toks.get(i + 1).map(String::as_str)
        } else {
            t.strip_prefix("--out=")
        };
        if let Some(v) = val {
            let v = v.trim();
            if !v.is_empty() && !v.starts_with('$') && (v.contains('\\') || v.contains('/')) {
                return Some(norm_path(v));
            }
        }
    }
    None
}

/// Parses the first local workspace path from `workspace_uris` (`["file:///d%3A/"]`).
pub fn parse_workspace_cwd(raw: &str) -> Option<String> {
    let v: Value = serde_json::from_str(raw).ok()?;
    for item in v.as_array()? {
        if let Some(uri) = item.as_str() {
            if let Some(path) = file_uri_to_path(uri) {
                return Some(path);
            }
        }
    }
    None
}

/// Unescapes a protobuf text-format double-quoted string (`\"`, `\\`, `\n`, `\ooo` UTF-8 octal bytes).
fn unescape_pbtxt_string(raw: &str) -> String {
    let b = raw.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            match b[i + 1] {
                b'n' => {
                    out.push(b'\n');
                    i += 2;
                }
                b't' => {
                    out.push(b'\t');
                    i += 2;
                }
                b'r' => {
                    out.push(b'\r');
                    i += 2;
                }
                b'"' => {
                    out.push(b'"');
                    i += 2;
                }
                b'\\' => {
                    out.push(b'\\');
                    i += 2;
                }
                b'0'..=b'7' if i + 3 < b.len() && (b'0'..=b'7').contains(&b[i + 2]) && (b'0'..=b'7').contains(&b[i + 3]) => {
                    let oct = ((b[i + 1] - b'0') << 6) | ((b[i + 2] - b'0') << 3) | (b[i + 3] - b'0');
                    out.push(oct);
                    i += 4;
                }
                other => {
                    out.push(other);
                    i += 2;
                }
            }
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Annotation {
    pub title: Option<String>,
    pub archived: bool,
}

/// Parses top-level `title:"..."` and `archived:true|false` fields from protobuf text-format
/// `~/.gemini/antigravity/annotations/<id>.pbtxt`, skipping quoted strings and nested `{...}` blocks
/// so substrings like `title:"archived:true 동작 분석"` never trigger false `archived` flags.
pub fn parse_annotation(text: &str) -> Annotation {
    let mut ann = Annotation::default();
    let b = text.as_bytes();
    let mut i = 0;
    let mut depth = 0usize;
    let skip_ws = |idx: &mut usize| {
        while *idx < b.len() && b[*idx].is_ascii_whitespace() {
            *idx += 1;
        }
    };
    let read_quoted = |idx: &mut usize| -> String {
        *idx += 1; // opening '"'
        let start = *idx;
        let mut esc = false;
        while *idx < b.len() {
            if esc {
                esc = false;
            } else if b[*idx] == b'\\' {
                esc = true;
            } else if b[*idx] == b'"' {
                let raw = &text[start..*idx];
                *idx += 1;
                return unescape_pbtxt_string(raw);
            }
            *idx += 1;
        }
        unescape_pbtxt_string(&text[start..])
    };
    while i < b.len() {
        skip_ws(&mut i);
        if i >= b.len() {
            break;
        }
        match b[i] {
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                depth = depth.saturating_sub(1);
                i += 1;
            }
            b'"' => {
                let _ = read_quoted(&mut i);
            }
            c if c.is_ascii_alphabetic() || c == b'_' => {
                let kstart = i;
                while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                    i += 1;
                }
                let key = &text[kstart..i];
                skip_ws(&mut i);
                if i < b.len() && b[i] == b':' {
                    i += 1;
                    skip_ws(&mut i);
                    if i < b.len() && b[i] == b'"' {
                        let val = read_quoted(&mut i);
                        if depth == 0 && key == "title" {
                            let t = val.trim().to_string();
                            if !t.is_empty() {
                                ann.title = Some(t);
                            }
                        }
                    } else if i < b.len() && b[i] == b'{' {
                        depth += 1;
                        i += 1;
                    } else {
                        let vstart = i;
                        while i < b.len() && !b[i].is_ascii_whitespace() && !matches!(b[i], b'{' | b'}' | b',' | b';') {
                            i += 1;
                        }
                        if depth == 0 && key == "archived" {
                            ann.archived = &text[vstart..i] == "true";
                        }
                    }
                }
            }
            _ => i += 1,
        }
    }
    ann
}

/// Reads an Antigravity conversation's title from its `annotations/<id>.pbtxt` file, if present.
pub fn annotation_title(home: &Path, id: &str) -> Option<String> {
    if id.is_empty() || id.contains(['/', '\\', '.']) {
        return None;
    }
    let path = home.join(".gemini").join("antigravity").join("annotations").join(format!("{id}.pbtxt"));
    let text = files::read_trimmed(&path, 8192)?;
    parse_annotation(&text).title.map(|t| short(&t, 40))
}

/// Extracts `task id: <conv-id>/task-<n>` from Antigravity background task `GENERIC RUNNING` content.
fn extract_bg_task_id(content: &str) -> Option<String> {
    let marker = "task id:";
    let pos = content.find(marker)?;
    let rest = content[pos + marker.len()..].trim_start();
    let tok: String = rest.chars().take_while(|c| !c.is_whitespace() && *c != '"' && *c != '\'').collect();
    (!tok.is_empty()).then_some(tok)
}

fn tool_activity(name: &str, args: &Value, at: i64) -> Activity {
    let arg_str = |k: &str| args.get(k).and_then(unquote_arg);
    let file = || arg_str("Path").or_else(|| arg_str("AbsolutePath")).map(|p| basename(&p)).unwrap_or_else(|| "파일".into());
    let (kind, label) = match name {
        "read_file" => (ActivityKind::Read, format!("{} 읽는 중", file())),
        "edit_file" | "write_file" => (ActivityKind::Edit, format!("{} 고치는 중", file())),
        "run_command" => {
            if let Some(summary) = arg_str("toolSummary").filter(|s| !s.trim().is_empty()) {
                (ActivityKind::Test, short(summary.trim(), 28))
            } else {
                let prog = arg_str("CommandLine").map(|c| program_of(&c)).unwrap_or_default();
                (ActivityKind::Test, if prog.is_empty() { "명령 실행 중".into() } else { format!("{} 실행 중", short(&prog, 16)) })
            }
        }
        "search_web" => (ActivityKind::Search, "웹에서 찾는 중".into()),
        "call_mcp_tool" => {
            let srv = arg_str("ServerName").unwrap_or_else(|| "MCP".into());
            (ActivityKind::Search, format!("{} 도구 쓰는 중", short(&srv, 14)))
        }
        "invoke_subagent" => {
            let who = arg_str("Role").or_else(|| arg_str("TypeName")).unwrap_or_else(|| "하위 에이전트".into());
            (ActivityKind::Delegate, format!("{}에 맡기는 중", short(&who, 18)))
        }
        "swarm" => (ActivityKind::Delegate, "스웜 워커 조율 중".into()),
        "ask_question" => (ActivityKind::Wait, "질문하고 기다리는 중".into()),
        "update_focus" => {
            let f = arg_str("focus").unwrap_or_else(|| "작업 중".into());
            (ActivityKind::Think, short(&f, 30))
        }
        "update_steps" => (ActivityKind::Think, "진행 단계 갱신 중".into()),
        "manage_task" | "schedule" => (ActivityKind::Wait, "백그라운드 작업 확인 중".into()),
        n if n.starts_with("mcp_") => (ActivityKind::Search, format!("{} 도구 쓰는 중", short(n.trim_start_matches("mcp_"), 14))),
        n => (ActivityKind::Think, format!("{} 쓰는 중", short(n, 16))),
    };
    Activity { kind, label, started_at: at }
}

#[derive(Debug, Clone, Default)]
pub struct AgyTranscript {
    pub model: Option<String>,
    pub activity: Option<Activity>,
    pub steps: VecDeque<Step>,
    pub started_ms: Option<i64>,
    pub last_record_ms: i64,
    pub last_user_input_ms: Option<i64>,
    /// Expected `step_index` of the `GENERIC` result for an open `ask_question` tool call
    /// (`Some(planner_step + 1 + tool_idx)`, or `Some(-1)` if `step_index` was omitted).
    pub pending_ask_step: Option<i64>,
    /// `step_index` of the `PLANNER_RESPONSE` that opened `pending_ask_step`.
    pending_ask_planner: Option<i64>,
    /// Active background tasks (`task_id` or `"step:<n>"` → started_at_ms); pruned on completion.
    pub bg_tasks: HashMap<String, i64>,
    /// Newest quota/rate-limit error not followed by a normal planner response or user input.
    pub quota: Option<(i64, Option<i64>, String)>,
    /// Expected `GENERIC` `step_index` → launch timestamp for `claude-worker run/fork` calls.
    cw_pending_steps: HashMap<i64, i64>,
    pub cw_launches: Vec<(String, i64, i64)>,
    /// Expected `GENERIC` `step_index` → launch timestamp for verified external worker launch calls.
    launch_pending_steps: HashMap<i64, i64>,
    /// External worker references (`op-...`, `runId`, `--out` path) seen from actual launch calls.
    pub refs: Vec<(AgyRefKey, i64)>,
}

impl AgyTranscript {
    pub fn pending_ask_question(&self) -> bool {
        self.pending_ask_step.is_some()
    }

    /// True if at least one tracked background task is still uncompleted and within `BG_ACTIVE_MS`.
    pub fn fresh_bg_started_at(&self, now: i64) -> Option<i64> {
        self.bg_tasks
            .values()
            .copied()
            .filter(|&t| t <= now + 5_000 && now - t <= BG_ACTIVE_MS)
            .max()
    }

    fn push_ref(&mut self, key: AgyRefKey, at: i64) {
        // Avoid duplicating the exact same reference within the same launch burst, while allowing
        // later re-dispatches that reuse the same `--out` path to record their new timestamp.
        if let Some(existing) = self.refs.iter_mut().rev().find(|(k, _)| *k == key) {
            if (at - existing.1).abs() <= 5_000 {
                existing.1 = existing.1.max(at);
                return;
            }
        }
        self.refs.push((key, at));
        if self.refs.len() > MAX_REFS {
            self.refs.remove(0);
        }
    }

    fn harvest_text_refs(&mut self, text: &str, at: i64) {
        for op in extract_op_ids(text) {
            self.push_ref(AgyRefKey::OpId(op), at);
        }
        for rid in extract_run_ids(text) {
            self.push_ref(AgyRefKey::RunId(rid), at);
        }
    }

    pub fn apply(&mut self, v: &Value) {
        let at = v["created_at"].as_str().and_then(parse_iso_ms).unwrap_or(self.last_record_ms);
        if at > 0 {
            if self.started_ms.is_none() {
                self.started_ms = Some(at);
            }
            self.last_record_ms = self.last_record_ms.max(at);
        }
        let step_idx = v["step_index"].as_i64();
        let kind = v["type"].as_str().unwrap_or("");
        let status = v["status"].as_str().unwrap_or("");
        match kind {
            "USER_INPUT" => {
                self.pending_ask_step = None;
                self.pending_ask_planner = None;
                self.quota = None;
                if at > 0 {
                    self.last_user_input_ms = Some(at);
                }
                self.activity = Some(Activity { kind: ActivityKind::Think, label: "생각 중".into(), started_at: at });
            }
            "PLANNER_RESPONSE" => {
                // Only a newer planner turn clears a prior `ask_question` wait.
                if let Some(prev_p) = self.pending_ask_planner {
                    if step_idx.is_none_or(|s| s > prev_p) {
                        self.pending_ask_step = None;
                        self.pending_ask_planner = None;
                    }
                }
                if let Some(m) = v["model"].as_str().filter(|m| !m.is_empty()) {
                    self.model = Some(pretty_model(m));
                }
                if self.quota.as_ref().is_some_and(|q| at > q.0) {
                    self.quota = None;
                }
                let mut used_tool = false;
                if let Some(calls) = v["tool_calls"].as_array() {
                    for (tool_i, tc) in calls.iter().enumerate() {
                        let name = tc["name"].as_str().unwrap_or("");
                        if name.is_empty() {
                            continue;
                        }
                        used_tool = true;
                        let args = &tc["args"];
                        let act = tool_activity(name, args, at);
                        if name != "update_steps" {
                            self.steps.push_back(Step { kind: act.kind, label: act.label.clone(), at });
                            while self.steps.len() > 6 {
                                self.steps.pop_front();
                            }
                            self.activity = Some(act);
                        }
                        let expected_step = step_idx.map(|s| s + 1 + tool_i as i64).unwrap_or(-1);
                        if name == "ask_question" {
                            self.pending_ask_step = Some(expected_step);
                            self.pending_ask_planner = Some(step_idx.unwrap_or(-1));
                        }
                        if name == "run_command" {
                            if let Some(cmd) = args.get("CommandLine").and_then(unquote_arg) {
                                if creates_cw_job(&cmd) {
                                    self.cw_pending_steps.insert(expected_step, at);
                                    if self.cw_pending_steps.len() > 64 {
                                        self.cw_pending_steps.clear();
                                        self.cw_pending_steps.insert(expected_step, at);
                                    }
                                }
                                let paths = launch_paths(&cmd);
                                if !paths.is_empty() || is_worker_launch_cmd(&cmd) {
                                    self.launch_pending_steps.insert(expected_step, at);
                                    if self.launch_pending_steps.len() > 64 {
                                        self.launch_pending_steps.clear();
                                        self.launch_pending_steps.insert(expected_step, at);
                                    }
                                    for path in paths {
                                        self.push_ref(AgyRefKey::OutPath(path), at);
                                    }
                                    self.harvest_text_refs(&cmd, at);
                                }
                            }
                        }
                    }
                }
                if !used_tool && status == "DONE" {
                    self.activity = None;
                }
            }
            "GENERIC" => {
                let content = v["content"].as_str().unwrap_or("");
                let step_key = step_idx.map(|s| format!("step:{s}"));
                if status == "RUNNING" {
                    let key = extract_bg_task_id(content).or(step_key).unwrap_or_else(|| format!("at:{at}"));
                    self.bg_tasks.insert(key, at);
                    if self.bg_tasks.len() > 64 {
                        if let Some(oldest) = self.bg_tasks.iter().min_by_key(|(_, &t)| t).map(|(k, _)| k.clone()) {
                            self.bg_tasks.remove(&oldest);
                        }
                    }
                } else if status == "DONE" || status == "ERROR" {
                    if let Some(sk) = &step_key {
                        self.bg_tasks.remove(sk);
                    }
                    if let Some(tid) = extract_bg_task_id(content) {
                        self.bg_tasks.remove(&tid);
                    }
                    // Clear `ask_question` wait ONLY when this GENERIC step is the matching ask_question result.
                    if let Some(exp) = self.pending_ask_step {
                        if exp == -1 || step_idx == Some(exp) {
                            self.pending_ask_step = None;
                            self.pending_ask_planner = None;
                        }
                    }
                }

                // Exact step-index correlation for `claude-worker` launches.
                let cw_key = step_idx.filter(|s| self.cw_pending_steps.contains_key(s)).or_else(|| self.cw_pending_steps.contains_key(&-1).then_some(-1));
                if let Some(k) = cw_key {
                    let asked = self.cw_pending_steps[&k];
                    let jobs = cw_job_ids(content);
                    for job in jobs {
                        if !self.cw_launches.iter().any(|(j, a, _)| *j == job && *a == asked) {
                            self.cw_launches.push((job, asked, at));
                        }
                    }
                    while self.cw_launches.len() > MAX_REFS {
                        self.cw_launches.remove(0);
                    }
                    if status == "DONE" || status == "ERROR" {
                        self.cw_pending_steps.remove(&k);
                    }
                }

                // Exact step-index correlation for external worker launches (codex-worker / cos-worker / etc.).
                let launch_key = step_idx
                    .filter(|s| self.launch_pending_steps.contains_key(s))
                    .or_else(|| self.launch_pending_steps.contains_key(&-1).then_some(-1));
                if let Some(k) = launch_key {
                    let launch_at = self.launch_pending_steps[&k];
                    if !content.is_empty() {
                        self.harvest_text_refs(content, launch_at);
                    }
                    if status == "DONE" || status == "ERROR" {
                        self.launch_pending_steps.remove(&k);
                    }
                }
            }
            "SYSTEM_MESSAGE" => {
                let content = v["content"].as_str().unwrap_or("");
                if !self.bg_tasks.is_empty() && (content.contains("finished with result") || content.contains("Command exited") || content.contains("Task id")) {
                    self.bg_tasks.retain(|tid, _| !content.contains(tid.as_str()));
                }
            }
            "ERROR_MESSAGE" => {
                let err = v["error"].as_str().or(v["content"].as_str()).unwrap_or("");
                if looks_like_quota(err) || err.to_lowercase().contains("resource_exhausted") {
                    let reset = resets_in_ms(err).map(|d| at + d);
                    self.quota = Some((at, reset, short(err, 60)));
                    self.activity = None;
                }
            }
            _ => {}
        }
    }
}

struct Track {
    tail: JsonlTail,
    t: AgyTranscript,
}

pub struct AntigravityReader {
    home: PathBuf,
    /// Last (db stamp, wal stamp) successfully read.
    db_stamp: Option<(Option<Stamp>, Option<Stamp>)>,
    last_db_read: i64,
    last_db_ok: i64,
    summaries: Vec<AgySummary>,
    tracks: HashMap<String, Track>,
    past_launches: HashMap<String, PastLaunches>,
    annotations: HashMap<String, (Option<Stamp>, Annotation)>,
    titles: HashMap<String, String>,
    /// Conversations marked `Vanished`/`Lost` at `(last_act_ms, step_count)` because
    /// `Antigravity.exe` died or restarted on a newer process generation.
    vanished_at: HashMap<String, (i64, i64)>,
    /// Last observed live `Antigravity.exe` process generation `(pid, created_ms)`.
    last_app_gen: Option<(u32, i64)>,
}

struct PastLaunches {
    modified: i64,
    refs: Vec<(AgyRefKey, i64)>,
}

impl AntigravityReader {
    pub fn new(home: PathBuf) -> Self {
        Self {
            home,
            db_stamp: None,
            last_db_read: i64::MIN / 2,
            last_db_ok: 0,
            summaries: Vec::new(),
            tracks: HashMap::new(),
            past_launches: HashMap::new(),
            annotations: HashMap::new(),
            titles: HashMap::new(),
            vanished_at: HashMap::new(),
            last_app_gen: None,
        }
    }

    fn agy_dir(&self) -> PathBuf {
        self.home.join(".gemini").join("antigravity")
    }

    fn db_path(&self) -> PathBuf {
        self.agy_dir().join("conversation_summaries.db")
    }

    /// Refreshes the SQLite summary cache (stamp-gated) and reports whether any non-CLI desktop
    /// conversation currently appears running or waiting on a background task.
    pub fn refresh_and_has_active(&mut self, now: i64) -> bool {
        self.refresh_db(now);
        self.has_active()
    }

    /// True when any non-CLI desktop conversation currently appears running or waiting on a
    /// background task (used by `Engine` to avoid process snapshots when Antigravity is quiet).
    pub fn has_active(&self) -> bool {
        self.summaries
            .iter()
            .any(|s| s.source.is_empty() && (s.status == "CASCADE_RUN_STATUS_RUNNING" || s.not_fully_idle))
    }

    /// Cached title for any Antigravity conversation seen in summaries or annotations.
    pub fn title_of(&self, id: &str) -> Option<String> {
        self.titles.get(id).cloned().or_else(|| annotation_title(&self.home, id))
    }

    fn read_annotation(&mut self, id: &str) -> Annotation {
        if id.is_empty() || id.contains(['/', '\\', '.']) {
            return Annotation::default();
        }
        let path = self.agy_dir().join("annotations").join(format!("{id}.pbtxt"));
        let st = files::stamp(&path);
        if let Some((prev, ann)) = self.annotations.get(id) {
            if *prev == st {
                return ann.clone();
            }
        }
        let ann = st
            .and_then(|_| files::read_trimmed(&path, 8192))
            .map(|t| parse_annotation(&t))
            .unwrap_or_default();
        self.annotations.insert(id.to_string(), (st, ann.clone()));
        ann
    }

    fn refresh_db(&mut self, now: i64) {
        let db = self.db_path();
        let wal = self.agy_dir().join("conversation_summaries.db-wal");
        let st = (files::stamp(&db), files::stamp(&wal));
        if st.0.is_none() {
            self.db_stamp = Some(st);
            self.summaries.clear();
            self.tracks.clear();
            self.past_launches.clear();
            self.vanished_at.clear();
            self.last_db_read = now;
            return;
        }
        let unchanged = self.db_stamp == Some(st);
        if unchanged && now >= self.last_db_read && now - self.last_db_read < DB_RESCAN_MS {
            return;
        }
        self.last_db_read = now;
        let cutoff_sql = format_utc_sql(now.saturating_sub(crate::aistudio::WINDOW_MS));
        match sqlite::query_recent(&db, &cutoff_sql) {
            Ok(rows) => {
                self.db_stamp = Some(st);
                self.last_db_ok = now;
                for r in &rows {
                    if !r.title.is_empty() {
                        self.titles.insert(r.conversation_id.clone(), short(&r.title, 40));
                    }
                }
                if self.titles.len() > 512 {
                    self.titles.clear();
                    for r in &rows {
                        if !r.title.is_empty() {
                            self.titles.insert(r.conversation_id.clone(), short(&r.title, 40));
                        }
                    }
                }
                self.summaries = rows;
            }
            Err(_) => {
                // Fail closed after transient SQLITE_BUSY grace expires so crashed/locked DBs
                // never keep showing stale RUNNING sessions.
                if self.last_db_ok == 0 || now - self.last_db_ok > DB_BUSY_GRACE_MS || now < self.last_db_ok {
                    self.summaries.clear();
                }
            }
        }
    }

    fn poll_transcript(&mut self, id: &str) -> &AgyTranscript {
        let path = self.agy_dir().join("brain").join(id).join(".system_generated").join("logs").join("transcript.jsonl");
        let track = self
            .tracks
            .entry(id.to_string())
            .or_insert_with(|| Track { tail: JsonlTail::new(path, Some(FIRST_WINDOW)), t: AgyTranscript::default() });
        let chunk = track.tail.poll();
        if chunk.reset {
            track.t = AgyTranscript::default();
        }
        for line in &chunk.lines {
            track.t.apply(line);
        }
        &track.t
    }

    // Only take launch evidence from older conversations. Bound cold reads per tick,
    // discard the transcript, and never give these conversations a seat in the live map.
    fn past_refs(&mut self, s: &AgySummary, budget: &mut usize) -> &[(AgyRefKey, i64)] {
        let id = &s.conversation_id;
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
            return &[];
        }
        if self.past_launches.get(id).is_none_or(|p| p.modified != s.last_modified_ms) {
            if *budget == 0 { return &[]; }
            *budget -= 1;
            let path = self.agy_dir().join("brain").join(id).join(".system_generated").join("logs").join("transcript.jsonl");
            let mut tail = JsonlTail::new(path, Some(2 * FIRST_WINDOW));
            tail.only_lines_with(b"run_command");
            let mut tr = AgyTranscript::default();
            for line in &tail.poll().lines {
                tr.apply(line);
            }
            self.past_launches.insert(id.clone(), PastLaunches { modified: s.last_modified_ms, refs: tr.refs });
        }
        &self.past_launches[id].refs
    }

    /// Scans Antigravity desktop sessions and their subagent / `/swarm` dispatches.
    /// `agy_app`: liveness and process generation `(pid, created_ms)` of `Antigravity.exe`.
    /// When `Some(AppLiveness::Dead)` or when the running app instance was created after a row's
    /// last activity (or changed generation between ticks), stale DB `RUNNING` rows are latched
    /// in `vanished_at` as `Stopped(Vanished)` / `Lost` until real new progress occurs.
    pub fn scan(&mut self, now: i64, agy_app: Option<AppLiveness>) -> AntigravityScan {
        self.refresh_db(now);
        let summaries = self.summaries.clone();
        let app_gen_changed = match agy_app {
            Some(AppLiveness::Running { pid, created_ms }) if pid > 0 || created_ms > 0 => {
                let prev = self.last_app_gen.replace((pid, created_ms));
                prev.is_some_and(|p| p != (pid, created_ms))
            }
            Some(AppLiveness::Dead) => {
                self.last_app_gen = None;
                false
            }
            _ => false,
        };
        let app_created_ms = match agy_app {
            Some(AppLiveness::Running { created_ms, .. }) if created_ms > 0 && created_ms <= now + 5_000 => Some(created_ms),
            _ => None,
        };
        let app_dead = matches!(agy_app, Some(AppLiveness::Dead));
        let app_running = matches!(agy_app, Some(AppLiveness::Running { .. }));

        // Map each child conversation to its parent so nested chains (A → B → C) resolve to root lead A.
        let parent_of: HashMap<&str, &str> = summaries
            .iter()
            .filter(|s| !s.parent_conversation_id.is_empty())
            .map(|s| (s.conversation_id.as_str(), s.parent_conversation_id.as_str()))
            .collect();
        let resolve_root = |start: &str| -> String {
            let mut cur = start;
            for _ in 0..8 {
                match parent_of.get(cur) {
                    Some(&p) if !p.is_empty() && p != cur => cur = p,
                    _ => break,
                }
            }
            cur.to_string()
        };

        let mut active_ids = HashSet::new();
        let mut out = AntigravityScan::default();

        let mut past_budget = 2;
        self.past_launches.retain(|id,_| summaries.iter().any(|s| s.conversation_id == *id));
        for s in &summaries {
            // CLI trajectories (`agy-worker`, `agy -p /usage`) are not interactive desktop sessions.
            if !s.source.is_empty() {
                continue;
            }
            let is_child = s.nesting_depth > 0 || !s.parent_conversation_id.is_empty();
            let is_running = s.status == "CASCADE_RUN_STATUS_RUNNING";
            let recent = now - s.last_modified_ms <= VISIBLE_MS;
            let ann = if is_child || !recent && !is_running && !s.not_fully_idle { Annotation::default() } else { self.read_annotation(&s.conversation_id) };
            if !is_running && !s.not_fully_idle && (!recent || ann.archived) {
                if now.saturating_sub(s.last_modified_ms) <= crate::aistudio::WINDOW_MS && (!is_child || !s.parent_conversation_id.is_empty()) {
                    let session_id = resolve_root(&s.conversation_id);
                    for (key, at_ms) in self.past_refs(s, &mut past_budget) {
                        out.worker_refs.push(AgyWorkerRef { session_id: session_id.clone(), key: key.clone(), at_ms: *at_ms });
                    }
                }
                continue;
            }
            active_ids.insert(s.conversation_id.clone());
            let tr = self.poll_transcript(&s.conversation_id).clone();
            let last_act_ms = tr.last_record_ms.max(s.last_modified_ms);

            // Latch vanish state across crash, generation restart, or pre-startup stale RUNNING rows.
            let older_than_app = app_created_ms.is_some_and(|c| last_act_ms + 5_000 < c);
            let was_vanished = if !is_running && !s.not_fully_idle {
                self.vanished_at.remove(&s.conversation_id);
                false
            } else if app_dead || older_than_app {
                self.vanished_at.insert(s.conversation_id.clone(), (last_act_ms, s.step_count));
                true
            } else if app_gen_changed {
                let progressed = self
                    .vanished_at
                    .get(&s.conversation_id)
                    .is_some_and(|&(v_ms, v_steps)| last_act_ms > v_ms || s.step_count > v_steps);
                if progressed {
                    self.vanished_at.remove(&s.conversation_id);
                    false
                } else {
                    self.vanished_at.insert(s.conversation_id.clone(), (last_act_ms, s.step_count));
                    true
                }
            } else if let Some(&(v_ms, v_steps)) = self.vanished_at.get(&s.conversation_id) {
                if app_running && (last_act_ms > v_ms || s.step_count > v_steps) {
                    self.vanished_at.remove(&s.conversation_id);
                    false
                } else {
                    true
                }
            } else {
                false
            };

            let bg_fresh_at = tr.fresh_bg_started_at(now);

            if is_child {
                let root_lead = if !s.parent_conversation_id.is_empty() {
                    Some(resolve_root(&s.parent_conversation_id))
                } else {
                    None
                };
                // Propagate external worker launches made by subagents / swarm workers to their root lead.
                if let Some(root_id) = &root_lead {
                    for (job, asked_at, answered_at) in &tr.cw_launches {
                        out.cw_launches.push(CwLaunch {
                            job: job.clone(),
                            session: root_id.clone(),
                            asked_at: *asked_at,
                            answered_at: *answered_at,
                        });
                    }
                    for (key, at_ms) in &tr.refs {
                        out.worker_refs.push(AgyWorkerRef {
                            session_id: root_id.clone(),
                            key: key.clone(),
                            at_ms: *at_ms,
                        });
                    }
                }

                let is_builtin = BUILTIN_SUBAGENTS.contains(&s.agent_name.as_str());
                // COS P2 #17: route destination key and quota group by the actual observed model
                // (Gemini vs Claude·GPT vs unknown before the first PLANNER_RESPONSE).
                let model_group = match tr.model.as_deref() {
                    None => "unknown",
                    Some(m) => {
                        let ml = m.to_ascii_lowercase();
                        if ml.contains("claude") || ml.contains("gpt") || ml.contains("opus") || ml.contains("sonnet") {
                            "claude-gpt"
                        } else {
                            "gemini"
                        }
                    }
                };
                let dest = if is_builtin {
                    let (key, label) = match model_group {
                        "claude-gpt" => ("sub:google:claude-gpt".into(), "Antigravity 하위 · Claude·GPT".into()),
                        "unknown" => ("sub:google:unknown".into(), "Antigravity 하위 에이전트".into()),
                        _ => ("sub:google".into(), "Antigravity 하위 에이전트".into()),
                    };
                    Destination { key, label, lane: Lane::Subagent, vendor: Some(Vendor::Google), provider: None }
                } else {
                    let (key, label) = match model_group {
                        "claude-gpt" => ("sub:agy-swarm:claude-gpt".into(), "Antigravity 스웜 · Claude·GPT".into()),
                        "unknown" => ("sub:agy-swarm:unknown".into(), "Antigravity 스웜".into()),
                        _ => ("sub:agy-swarm".into(), "Antigravity 스웜".into()),
                    };
                    Destination { key, label, lane: Lane::Subagent, vendor: Some(Vendor::Google), provider: None }
                };
                let role = if s.agent_name.is_empty() { "subagent" } else { s.agent_name.as_str() };
                let task_label = if !s.title.is_empty() {
                    short(&format!("{role} · {}", s.title), 40)
                } else if !s.preview.is_empty() {
                    let first_line = s.preview.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
                    if first_line.is_empty() {
                        short(role, 40)
                    } else if is_builtin {
                        short(&format!("{role} · {}", first_line.trim()), 40)
                    } else {
                        short(&format!("@{role} · {}", first_line.trim()), 40)
                    }
                } else if is_builtin {
                    role.to_string()
                } else {
                    format!("@{role}")
                };

                let child_bg_active = s.not_fully_idle && !was_vanished && !app_dead && now - last_act_ms <= BG_ACTIVE_MS;
                let (state, ended_at, reason) = if s.killed {
                    (DispatchState::Done, Some(last_act_ms), Some("종료됨".into()))
                } else if is_running {
                    if was_vanished {
                        (DispatchState::Lost, Some(last_act_ms), Some("Antigravity가 종료됨".into()))
                    } else if now - last_act_ms > SILENT_MS && bg_fresh_at.is_none() {
                        (DispatchState::Lost, Some(last_act_ms), Some("기록이 오래 멈춤".into()))
                    } else {
                        (DispatchState::Running, None, None)
                    }
                } else if let Some((_, _, detail)) = &tr.quota {
                    (DispatchState::QuotaStopped, Some(last_act_ms), Some(detail.clone()))
                } else if child_bg_active {
                    (DispatchState::Running, None, None)
                } else {
                    (DispatchState::Done, Some(last_act_ms), None)
                };
                let started_at = tr.started_ms.or(s.last_user_input_ms).unwrap_or(s.last_modified_ms);
                out.dispatches.push(Dispatch {
                    id: format!("agy-sub/{}", s.conversation_id),
                    from_lead: root_lead,
                    origin_cwd: s.cwd.clone(),
                    lane: Lane::Subagent,
                    dest,
                    model: tr.model.clone().or_else(|| Some("Antigravity".into())),
                    effort: None,
                    task: Some(task_label),
                    state,
                    started_at,
                    ended_at,
                    reason,
                    rerouted_from: None,
                    tokens: None,
                    from_hint: None,
                });
                continue;
            }

            // Top-level Antigravity desktop conversation → Lead.
            let title = if !s.title.is_empty() {
                short(&s.title, 40)
            } else if let Some(t) = ann.title {
                short(&t, 40)
            } else if !s.preview.is_empty() {
                let first = s.preview.lines().find(|l| !l.trim().is_empty()).unwrap_or(&s.preview);
                short(first, 36)
            } else {
                s.cwd.as_deref().map(basename).filter(|n| !n.is_empty()).unwrap_or_else(|| "Antigravity 세션".into())
            };
            self.titles.insert(s.conversation_id.clone(), title.clone());

            let has_quota = tr.quota.as_ref().is_some_and(|(at, _, _)| s.last_user_input_ms.is_none_or(|u| *at >= u));
            let bg_active = s.not_fully_idle && !was_vanished && !app_dead && now - last_act_ms <= BG_ACTIVE_MS;

            let (state, stop, activity) = if s.killed {
                (LeadState::Idle, None, None)
            } else if is_running {
                if was_vanished {
                    (LeadState::Stopped, Some(StopReason::Vanished), None)
                } else if tr.pending_ask_question() {
                    (
                        LeadState::NeedsInput,
                        None,
                        Some(Activity { kind: ActivityKind::Wait, label: "질문하고 기다리는 중".into(), started_at: last_act_ms }),
                    )
                } else if now - last_act_ms > SILENT_MS && bg_fresh_at.is_none() {
                    (LeadState::Stopped, Some(StopReason::Silent { since: last_act_ms }), None)
                } else {
                    let act = tr
                        .activity
                        .clone()
                        .unwrap_or(Activity { kind: ActivityKind::Think, label: "생각 중".into(), started_at: last_act_ms });
                    (LeadState::Working, None, Some(act))
                }
            } else if has_quota {
                let (_, resets_at, detail) = tr.quota.as_ref().expect("checked");
                (LeadState::Stopped, Some(StopReason::Quota { resets_at: *resets_at, detail: Some(detail.clone()) }), None)
            } else if bg_active {
                let act = Activity {
                    kind: ActivityKind::Wait,
                    label: "백그라운드 작업 대기 중".into(),
                    started_at: bg_fresh_at.unwrap_or(last_act_ms),
                };
                (LeadState::Working, None, Some(act))
            } else {
                (LeadState::Idle, None, None)
            };

            let started_at = tr.started_ms.or(s.last_user_input_ms).unwrap_or(s.last_modified_ms);
            let turn_start = s.last_user_input_ms.or(tr.last_user_input_ms).filter(|&t| t > 0 && t <= now);
            let busy_since = (state == LeadState::Working).then(|| turn_start.unwrap_or(last_act_ms).min(now));

            for (job, asked_at, answered_at) in &tr.cw_launches {
                out.cw_launches.push(CwLaunch {
                    job: job.clone(),
                    session: s.conversation_id.clone(),
                    asked_at: *asked_at,
                    answered_at: *answered_at,
                });
            }
            for (key, at_ms) in &tr.refs {
                out.worker_refs.push(AgyWorkerRef {
                    session_id: s.conversation_id.clone(),
                    key: key.clone(),
                    at_ms: *at_ms,
                });
            }

            out.leads.push(Lead {
                id: s.conversation_id.clone(),
                vendor: Vendor::Google,
                title,
                model: tr.model.clone().or_else(|| Some("Antigravity".into())),
                cwd: s.cwd.clone(),
                started_at,
                updated_at: last_act_ms,
                state,
                stop,
                activity,
                steps: tr.steps.iter().cloned().collect(),
                account: None,
                busy_since,
            });
        }

        self.tracks.retain(|id, _| active_ids.contains(id));
        self.annotations.retain(|id, _| active_ids.contains(id));
        self.vanished_at.retain(|id, _| active_ids.contains(id));
        out
    }
}

/// Zero-dependency read-only SQLite access via Windows' built-in `winsqlite3.dll`.
#[cfg(windows)]
mod sqlite {
    use super::{parse_workspace_cwd, AgySummary, MAX_DB_ROWS};
    use crate::time::parse_iso_ms;
    use std::ffi::{c_char, c_int, c_void, CString};
    use std::path::Path;
    use std::sync::OnceLock;

    const SQLITE_OK: c_int = 0;
    const SQLITE_ROW: c_int = 100;
    const SQLITE_OPEN_READONLY: c_int = 0x0000_0001;
    #[cfg(test)]
    const SQLITE_OPEN_READWRITE: c_int = 0x0000_0002;
    #[cfg(test)]
    const SQLITE_OPEN_CREATE: c_int = 0x0000_0004;

    type Sqlite3 = c_void;
    type Sqlite3Stmt = c_void;

    struct Api {
        open_v2: unsafe extern "C" fn(*const c_char, *mut *mut Sqlite3, c_int, *const c_char) -> c_int,
        close_v2: unsafe extern "C" fn(*mut Sqlite3) -> c_int,
        busy_timeout: unsafe extern "C" fn(*mut Sqlite3, c_int) -> c_int,
        prepare_v2: unsafe extern "C" fn(*mut Sqlite3, *const c_char, c_int, *mut *mut Sqlite3Stmt, *mut *const c_char) -> c_int,
        bind_text: unsafe extern "C" fn(*mut Sqlite3Stmt, c_int, *const c_char, c_int, isize) -> c_int,
        step: unsafe extern "C" fn(*mut Sqlite3Stmt) -> c_int,
        column_text: unsafe extern "C" fn(*mut Sqlite3Stmt, c_int) -> *const u8,
        column_bytes: unsafe extern "C" fn(*mut Sqlite3Stmt, c_int) -> c_int,
        column_int64: unsafe extern "C" fn(*mut Sqlite3Stmt, c_int) -> i64,
        finalize: unsafe extern "C" fn(*mut Sqlite3Stmt) -> c_int,
        #[cfg(test)]
        exec: unsafe extern "C" fn(*mut Sqlite3, *const c_char, *const c_void, *mut c_void, *mut *mut c_char) -> c_int,
    }

    // SAFETY: function pointers loaded from a process-lifetime system DLL.
    unsafe impl Send for Api {}
    unsafe impl Sync for Api {}

    static API: OnceLock<Option<Api>> = OnceLock::new();

    fn api() -> Option<&'static Api> {
        API.get_or_init(|| {
            use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32};
            let wide: Vec<u16> = "winsqlite3.dll\0".encode_utf16().collect();
            unsafe {
                let h = LoadLibraryExW(wide.as_ptr(), std::ptr::null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32);
                if h.is_null() {
                    return None;
                }
                macro_rules! sym {
                    ($name:literal, $ty:ty) => {{
                        let p = GetProcAddress(h, concat!($name, "\0").as_ptr())?;
                        std::mem::transmute::<unsafe extern "system" fn() -> isize, $ty>(p)
                    }};
                }
                Some(Api {
                    open_v2: sym!("sqlite3_open_v2", unsafe extern "C" fn(*const c_char, *mut *mut Sqlite3, c_int, *const c_char) -> c_int),
                    close_v2: sym!("sqlite3_close_v2", unsafe extern "C" fn(*mut Sqlite3) -> c_int),
                    busy_timeout: sym!("sqlite3_busy_timeout", unsafe extern "C" fn(*mut Sqlite3, c_int) -> c_int),
                    prepare_v2: sym!("sqlite3_prepare_v2", unsafe extern "C" fn(*mut Sqlite3, *const c_char, c_int, *mut *mut Sqlite3Stmt, *mut *const c_char) -> c_int),
                    bind_text: sym!("sqlite3_bind_text", unsafe extern "C" fn(*mut Sqlite3Stmt, c_int, *const c_char, c_int, isize) -> c_int),
                    step: sym!("sqlite3_step", unsafe extern "C" fn(*mut Sqlite3Stmt) -> c_int),
                    column_text: sym!("sqlite3_column_text", unsafe extern "C" fn(*mut Sqlite3Stmt, c_int) -> *const u8),
                    column_bytes: sym!("sqlite3_column_bytes", unsafe extern "C" fn(*mut Sqlite3Stmt, c_int) -> c_int),
                    column_int64: sym!("sqlite3_column_int64", unsafe extern "C" fn(*mut Sqlite3Stmt, c_int) -> i64),
                    finalize: sym!("sqlite3_finalize", unsafe extern "C" fn(*mut Sqlite3Stmt) -> c_int),
                    #[cfg(test)]
                    exec: sym!("sqlite3_exec", unsafe extern "C" fn(*mut Sqlite3, *const c_char, *const c_void, *mut c_void, *mut *mut c_char) -> c_int),
                })
            }
        })
        .as_ref()
    }

    struct DbGuard {
        api: &'static Api,
        ptr: *mut Sqlite3,
    }
    impl Drop for DbGuard {
        fn drop(&mut self) {
            if !self.ptr.is_null() {
                unsafe {
                    (self.api.close_v2)(self.ptr);
                }
            }
        }
    }

    struct StmtGuard {
        api: &'static Api,
        ptr: *mut Sqlite3Stmt,
    }
    impl Drop for StmtGuard {
        fn drop(&mut self) {
            if !self.ptr.is_null() {
                unsafe {
                    (self.api.finalize)(self.ptr);
                }
            }
        }
    }

    unsafe fn col_str(api: &Api, stmt: *mut Sqlite3Stmt, idx: c_int) -> String {
        let ptr = (api.column_text)(stmt, idx);
        let len = (api.column_bytes)(stmt, idx);
        if ptr.is_null() || len <= 0 {
            return String::new();
        }
        let slice = std::slice::from_raw_parts(ptr, len as usize);
        String::from_utf8_lossy(slice).into_owned()
    }

    pub fn query_recent(db_path: &Path, cutoff_utc_sql: &str) -> Result<Vec<AgySummary>, String> {
        let api = api().ok_or_else(|| "winsqlite3.dll unavailable".to_string())?;
        let path_c = CString::new(db_path.to_string_lossy().as_bytes()).map_err(|_| "invalid db path".to_string())?;
        let mut db_ptr: *mut Sqlite3 = std::ptr::null_mut();
        let rc = unsafe { (api.open_v2)(path_c.as_ptr(), &mut db_ptr, SQLITE_OPEN_READONLY, std::ptr::null()) };
        let _db = DbGuard { api, ptr: db_ptr };
        if rc != SQLITE_OK || db_ptr.is_null() {
            return Err(format!("sqlite open rc={rc}"));
        }
        unsafe {
            (api.busy_timeout)(db_ptr, 50);
        }
        // Filter out CLI trajectories in SQL and sort active (RUNNING / not_fully_idle) rows first
        // so high-volume CLI or idle rows can never push live desktop sessions past LIMIT.
        let sql = CString::new(
            "SELECT conversation_id, title, preview, status, source, agent_name, \
             parent_conversation_id, nesting_depth, not_fully_idle, killed, \
             step_count, last_modified_time, last_user_input_time, workspace_uris \
             FROM conversation_summaries \
             WHERE source = '' \
               AND (status = 'CASCADE_RUN_STATUS_RUNNING' \
                    OR not_fully_idle != 0 \
                    OR last_modified_time >= ?1) \
             ORDER BY \
               CASE WHEN status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle != 0 THEN 0 ELSE 1 END, \
               last_modified_time DESC \
             LIMIT ?2",
        )
        .expect("static sql");
        let mut stmt_ptr: *mut Sqlite3Stmt = std::ptr::null_mut();
        let rc = unsafe { (api.prepare_v2)(db_ptr, sql.as_ptr(), -1, &mut stmt_ptr, std::ptr::null_mut()) };
        let _stmt = StmtGuard { api, ptr: stmt_ptr };
        if rc != SQLITE_OK || stmt_ptr.is_null() {
            return Err(format!("sqlite prepare rc={rc}"));
        }
        let cutoff_c = CString::new(cutoff_utc_sql).map_err(|_| "invalid cutoff".to_string())?;
        let limit_c = CString::new(MAX_DB_ROWS.to_string()).expect("digits");
        unsafe {
            // SQLITE_TRANSIENT = -1
            if (api.bind_text)(stmt_ptr, 1, cutoff_c.as_ptr(), -1, -1) != SQLITE_OK {
                return Err("sqlite bind cutoff failed".into());
            }
            if (api.bind_text)(stmt_ptr, 2, limit_c.as_ptr(), -1, -1) != SQLITE_OK {
                return Err("sqlite bind limit failed".into());
            }
        }
        let mut out = Vec::new();
        loop {
            let step_rc = unsafe { (api.step)(stmt_ptr) };
            if step_rc == SQLITE_ROW {
                let row = unsafe {
                    let conversation_id = col_str(api, stmt_ptr, 0);
                    let title = col_str(api, stmt_ptr, 1);
                    let preview = col_str(api, stmt_ptr, 2);
                    let status = col_str(api, stmt_ptr, 3);
                    let source = col_str(api, stmt_ptr, 4);
                    let agent_name = col_str(api, stmt_ptr, 5);
                    let parent_conversation_id = col_str(api, stmt_ptr, 6);
                    let nesting_depth = (api.column_int64)(stmt_ptr, 7);
                    let not_fully_idle = (api.column_int64)(stmt_ptr, 8) != 0;
                    let killed = (api.column_int64)(stmt_ptr, 9) != 0;
                    let step_count = (api.column_int64)(stmt_ptr, 10);
                    let mod_str = col_str(api, stmt_ptr, 11);
                    let ui_str = col_str(api, stmt_ptr, 12);
                    let ws_str = col_str(api, stmt_ptr, 13);
                    let last_modified_ms = parse_iso_ms(&mod_str).unwrap_or(0);
                    let last_user_input_ms = parse_iso_ms(&ui_str).filter(|&t| t > 946_684_800_000);
                    AgySummary {
                        conversation_id,
                        title,
                        preview,
                        status,
                        source,
                        agent_name,
                        parent_conversation_id,
                        nesting_depth,
                        not_fully_idle,
                        killed,
                        step_count,
                        last_modified_ms,
                        last_user_input_ms,
                        cwd: parse_workspace_cwd(&ws_str),
                    }
                };
                if !row.conversation_id.is_empty() {
                    out.push(row);
                }
            } else {
                // SQLITE_DONE (101) ends normally; anything else is an error (e.g. SQLITE_BUSY=5).
                if step_rc != 101 {
                    return Err(format!("sqlite step rc={step_rc}"));
                }
                break;
            }
        }
        Ok(out)
    }

    #[cfg(test)]
    pub fn exec_test_sql(db_path: &Path, sql: &str) -> Result<(), String> {
        let api = api().ok_or_else(|| "winsqlite3.dll unavailable".to_string())?;
        if let Some(p) = db_path.parent() {
            let _ = std::fs::create_dir_all(p);
        }
        let path_c = CString::new(db_path.to_string_lossy().as_bytes()).unwrap();
        let mut db_ptr: *mut Sqlite3 = std::ptr::null_mut();
        let rc = unsafe { (api.open_v2)(path_c.as_ptr(), &mut db_ptr, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, std::ptr::null()) };
        let _db = DbGuard { api, ptr: db_ptr };
        if rc != SQLITE_OK || db_ptr.is_null() {
            return Err(format!("test sqlite open rc={rc}"));
        }
        let sql_c = CString::new(sql).unwrap();
        let rc2 = unsafe { (api.exec)(db_ptr, sql_c.as_ptr(), std::ptr::null(), std::ptr::null_mut(), std::ptr::null_mut()) };
        if rc2 != SQLITE_OK {
            return Err(format!("test sqlite exec rc={rc2}"));
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod sqlite {
    use super::AgySummary;
    use std::path::Path;
    pub fn query_recent(_db_path: &Path, _cutoff_utc_sql: &str) -> Result<Vec<AgySummary>, String> {
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use crate::time::tests_support::iso;
    use serde_json::json;

    #[test]
    fn studio_file_refs_require_the_ais_lane() {
        assert_eq!(launch_paths(r#"& "C:\tools\gemini-lane.exe" ais ask --text "@D:\draft q.md" --out D:\r.md"#),
            [r"ais-in:d:\draft q.md", r"ais-out:d:\r.md"]);
        assert!(launch_paths(r#"gemini-lane web ask --text @D:\q.md --out D:\r.md"#).is_empty());
    }

    #[test]
    fn source_paths_require_an_actual_launch_not_an_incidental_mention() {
        let mut tr = AgyTranscript::default();
        let commands = [
            r#"python -X utf8 C:\tools\ds_worker.py --model v --file "D:\자료 폴더\실행.md""#,
            r#"$out = python C:\tools\ds_worker.py --file D:\docs\second.md"#,
            r#"$cos = 'C:\tools\cos-worker.exe'; $out = 'D:\자료 폴더\answer.txt'; & $cos ask --node oldlap --out $out"#,
            r#"rg 'python ds_worker.py --file D:\ignore.md' ."#,
            r#"cos-worker ask --out D:\dry.md --dry-run"#,
            r#"cos-worker status --out D:\status.md"#,
            r#"$CW = "$env:USERPROFILE\tools\cos-worker.exe"; & $CW ask --out "D:\live.txt""#,
            r#"$CW = "$env:USERPROFILE\tools\cos-worker.exe"; & $CW ask --out "D:\ignored.txt" --dry-run"#,
        ];
        for (i,cmd) in commands.iter().enumerate() {
            tr.apply(&serde_json::json!({"created_at":"2026-12-14T01:02:03Z","type":"PLANNER_RESPONSE",
                "status":"DONE","step_index":i,"tool_calls":[{"name":"run_command","args":{"CommandLine":cmd}}]}));
        }
        let paths: Vec<_> = tr.refs.iter().filter_map(|(k,_)| match k { AgyRefKey::OutPath(p)=>Some(p.as_str()),_=>None }).collect();
        assert_eq!(paths, [r"ds-file:d:\자료 폴더\실행.md", r"ds-file:d:\docs\second.md", r"d:\자료 폴더\answer.txt", r"d:\live.txt"]);
    }

    #[test]
    fn parses_double_quoted_args_launch_cmds_and_worker_refs() {
        assert_eq!(unquote_arg(&json!("\"C:\\\\dev\\\\a.rs\"")), Some("C:\\dev\\a.rs".into()));
        assert_eq!(unquote_arg(&json!("plain")), Some("plain".into()));
        assert_eq!(
            extract_op_ids("launched op-20261203T212209+0900-c41ded1e and op-20261203T212201+0900-f5a026cf"),
            vec!["op-20261203T212209+0900-c41ded1e", "op-20261203T212201+0900-f5a026cf"]
        );
        assert_eq!(extract_run_ids("runId=20261203T212233-2a0a2dfb done"), vec!["20261203T212233-2a0a2dfb"]);
        assert_eq!(
            extract_out_path_arg(r#"cos-worker.exe ask --node oldlap --out "C:\dev\axq\out.md" --workdir C:\dev\axq"#),
            Some("c:\\dev\\axq\\out.md".into())
        );
        // COS P1 #4: read-only search commands mentioning worker CLI names must NOT count as launches.
        assert!(!is_worker_launch_cmd(r#"rg "cos-worker ask" docs"#));
        assert!(!is_worker_launch_cmd(r#"python -c "print('codex-worker run')""#));
        assert!(is_worker_launch_cmd(r#"$CW = "C:\x\cos-worker.exe"; & $CW ask --node oldlap --mode write"#));
        assert!(is_worker_launch_cmd("& \"C:\\x\\codex-worker.exe\" run `\n --workdir C:\\dev"));
    }

    #[test]
    fn parses_pbtxt_annotation_skipping_quoted_substrings() {
        let raw = r#"title:"GAME \354\204\244\352\263\204"  archived:true  pinned:false"#;
        let ann = parse_annotation(raw);
        assert_eq!(ann.title.as_deref(), Some("GAME 설계"));
        assert!(ann.archived);

        // COS P3 #18: `archived:true` inside title string must NOT mark conversation archived.
        let tricky = r#"title:"archived:true 동작 분석"  archived:false  last_user_view_time:{seconds:1}"#;
        let ann2 = parse_annotation(tricky);
        assert_eq!(ann2.title.as_deref(), Some("archived:true 동작 분석"));
        assert!(!ann2.archived);
    }

    #[test]
    fn transcript_correlates_ask_question_bg_tasks_and_exact_launch_steps() {
        let mut tr = AgyTranscript::default();
        tr.apply(&json!({"step_index": 0, "type": "USER_INPUT", "status": "DONE", "created_at": "2026-12-03T12:00:00Z"}));
        // Turn 1: tool 0 = codex-worker launch (step 2), tool 1 = read-only inspection (step 3)
        tr.apply(&json!({
            "step_index": 1, "type": "PLANNER_RESPONSE", "status": "DONE", "created_at": "2026-12-03T12:00:02Z",
            "model": "gemini-4-neon-xhigh",
            "tool_calls": [
                {"name": "run_command", "args": {"CommandLine": "\"codex-worker.exe run --workdir C:\\\\dev\"", "toolSummary": "\"Launch codex\""}},
                {"name": "run_command", "args": {"CommandLine": "\"python inspect_receipts.py\""}}
            ]
        }));
        tr.apply(&json!({
            "step_index": 2, "type": "GENERIC", "status": "DONE", "created_at": "2026-12-03T12:00:05Z",
            "content": "started op-20261203T210005+0900-1234abcd"
        }));
        // Step 3 is the read-only python inspection in the SAME turn: foreign IDs must NOT be harvested.
        tr.apply(&json!({
            "step_index": 3, "type": "GENERIC", "status": "DONE", "created_at": "2026-12-03T12:00:06Z",
            "content": "foreign op-20261203T210006+0900-deadbeef and 20261203T210006-cafebabe"
        }));
        assert!(tr.refs.iter().any(|(k, _)| *k == AgyRefKey::OpId("op-20261203T210005+0900-1234abcd".into())));
        assert!(!tr.refs.iter().any(|(k, _)| *k == AgyRefKey::OpId("op-20261203T210006+0900-deadbeef".into())));
        assert!(!tr.refs.iter().any(|(k, _)| *k == AgyRefKey::RunId("20261203T210006-cafebabe".into())));

        // COS P1 #1: parallel update_steps (step 5) finishing before ask_question (step 6) must NOT clear wait!
        tr.apply(&json!({
            "step_index": 4, "type": "PLANNER_RESPONSE", "status": "DONE", "created_at": "2026-12-03T12:00:10Z",
            "tool_calls": [
                {"name": "update_steps", "args": {"steps": "[]"}},
                {"name": "ask_question", "args": {"questions": "[]"}}
            ]
        }));
        assert!(tr.pending_ask_question());
        tr.apply(&json!({"step_index": 5, "type": "GENERIC", "status": "DONE", "created_at": "2026-12-03T12:00:11Z", "content": "OK"}));
        assert!(tr.pending_ask_question(), "unrelated tool step 5 must not clear ask_question at step 6");
        tr.apply(&json!({"step_index": 6, "type": "GENERIC", "status": "DONE", "created_at": "2026-12-03T12:00:25Z", "content": "answered"}));
        assert!(!tr.pending_ask_question());

        // COS P1 #2: background task added on RUNNING and removed when SYSTEM_MESSAGE reports completion.
        let t_bg = parse_iso_ms("2026-12-03T12:01:00Z").unwrap();
        tr.apply(&json!({
            "step_index": 7, "type": "GENERIC", "status": "RUNNING", "created_at": "2026-12-03T12:01:00Z",
            "content": "Tool is running as a background task with task id: conv-1/task-7"
        }));
        assert_eq!(tr.fresh_bg_started_at(t_bg + 10_000), Some(t_bg));
        assert_eq!(tr.fresh_bg_started_at(t_bg + BG_ACTIVE_MS + 1), None, "expired bg task must not keep session working forever");
        tr.apply(&json!({
            "step_index": 8, "type": "SYSTEM_MESSAGE", "status": "DONE", "created_at": "2026-12-03T12:02:00Z",
            "content": "Task id \"conv-1/task-7\" finished with result: ok"
        }));
        assert_eq!(tr.fresh_bg_started_at(t_bg + 65_000), None);
    }

    #[cfg(windows)]
    #[test]
    fn end_to_end_sqlite_leads_subagents_swarm_crash_latch_and_nested_chain() {
        let d = TempDir::new("agy-reader");
        let now = parse_iso_ms("2026-12-03T12:30:00Z").unwrap();
        let db = d.path().join(".gemini/antigravity/conversation_summaries.db");
        let schema = r#"
            PRAGMA journal_mode=WAL;
            CREATE TABLE conversation_summaries (
                conversation_id text PRIMARY KEY,
                title text NOT NULL DEFAULT '',
                preview text NOT NULL DEFAULT '',
                status text NOT NULL DEFAULT '',
                source text NOT NULL DEFAULT '',
                agent_name text NOT NULL DEFAULT '',
                parent_conversation_id text NOT NULL DEFAULT '',
                nesting_depth integer NOT NULL DEFAULT 0,
                not_fully_idle numeric NOT NULL DEFAULT 0,
                killed numeric NOT NULL DEFAULT 0,
                step_count integer NOT NULL DEFAULT 0,
                last_modified_time datetime NOT NULL,
                last_user_input_time datetime NOT NULL,
                workspace_uris text NOT NULL DEFAULT '[]'
            );
            INSERT INTO conversation_summaries VALUES
                ('past', 'Past Session', '', 'CASCADE_RUN_STATUS_IDLE', '', '', '', 0, 0, 0, 1, '2026-12-03 10:30:00+00:00', '2026-12-03 10:29:00+00:00', '[]'),
                ('lead-run', 'Relay Patch', 'Relay Patch', 'CASCADE_RUN_STATUS_RUNNING', '', '', '', 0, 1, 0, 10, '2026-12-03 12:29:30+00:00', '2026-12-03 12:27:00+00:00', '["file:///d%3A/"]'),
                ('lead-ask', 'Ask Session', 'Ask', 'CASCADE_RUN_STATUS_RUNNING', '', '', '', 0, 1, 0, 11, '2026-12-03 12:29:40+00:00', '2026-12-03 12:28:00+00:00', '["file:///c%3A/dev/app"]'),
                ('lead-bg', 'Sprint Session', 'Sprint', 'CASCADE_RUN_STATUS_IDLE', '', '', '', 0, 1, 0, 8, '2026-12-03 12:25:00+00:00', '2026-12-03 12:20:00+00:00', '["file:///d%3A/"]'),
                ('lead-arch', 'Archived Session', 'Old', 'CASCADE_RUN_STATUS_IDLE', '', '', '', 0, 0, 0, 4, '2026-12-03 12:20:00+00:00', '2026-12-03 12:19:00+00:00', '["file:///d%3A/"]'),
                ('cli-run', '', 'CLI worker', 'CASCADE_RUN_STATUS_RUNNING', 'CORTEX_TRAJECTORY_SOURCE_CLI', '', '', 0, 0, 0, 2, '2026-12-03 12:29:50+00:00', '2026-12-03 12:29:00+00:00', '["file:///d%3A/"]'),
                ('sub-1', '', 'Check logs', 'CASCADE_RUN_STATUS_RUNNING', '', 'research', 'lead-run', 1, 0, 0, 5, '2026-12-03 12:29:45+00:00', '0001-01-01 00:00:00+00:00', '["file:///d%3A/"]'),
                ('swarm-1', '', 'Verify GPU', 'CASCADE_RUN_STATUS_RUNNING', '', 'cos-architect', 'lead-run', 1, 0, 1, 6, '2026-12-03 12:28:00+00:00', '0001-01-01 00:00:00+00:00', '["file:///d%3A/"]'),
                ('nested-1', '', 'Deep helper', 'CASCADE_RUN_STATUS_IDLE', '', 'research', 'sub-1', 2, 1, 0, 3, '2026-12-03 12:29:40+00:00', '0001-01-01 00:00:00+00:00', '["file:///d%3A/"]');
        "#;
        sqlite::exec_test_sql(&db, schema).expect("seed sqlite");
        let launch = json!({"step_index": 3,"type":"PLANNER_RESPONSE","status":"DONE","created_at":iso(now-7_200_000),
            "tool_calls":[{"name":"run_command","args":{"CommandLine":r#"gemini-lane ais ask --text @D:\draft.md"#}}]});
        d.write(".gemini/antigravity/brain/past/.system_generated/logs/transcript.jsonl", &format!("{launch}\n"));

        d.write(".gemini/antigravity/annotations/lead-arch.pbtxt", "title:\"Archived Session\"  archived:true");
        d.write(
            ".gemini/antigravity/brain/lead-ask/.system_generated/logs/transcript.jsonl",
            &format!(
                "{}\n",
                json!({
                    "step_index": 10, "type": "PLANNER_RESPONSE", "status": "DONE", "created_at": iso(now - 10_000),
                    "model": "gemini-4-neon-xhigh",
                    "tool_calls": [{"name": "ask_question", "args": {"questions": "[]"}}]
                })
            ),
        );
        d.write(
            ".gemini/antigravity/brain/lead-run/.system_generated/logs/transcript.jsonl",
            &format!(
                "{}\n",
                json!({
                    "step_index": 5, "type": "PLANNER_RESPONSE", "status": "DONE", "created_at": iso(now - 5_000),
                    "model": "gemini-4-neon-xhigh",
                    "tool_calls": [{"name": "edit_file", "args": {"Path": "\"D:\\\\relay\\\\engine.rs\""}}]
                })
            ),
        );

        let mut reader = AntigravityReader::new(d.path().to_path_buf());
        let app_gen1 = Some(AppLiveness::Running { pid: 1000, created_ms: now - 3_600_000 });
        let scan = reader.scan(now, app_gen1);
        assert_eq!(scan.leads.len(), 3);
        assert!(!scan.leads.iter().any(|l| l.id == "past"));
        assert!(scan.worker_refs.iter().any(|r| r.session_id == "past" && r.key == AgyRefKey::OutPath(r"ais-in:d:\draft.md".into())));
        let run = scan.leads.iter().find(|l| l.id == "lead-run").unwrap();
        assert_eq!(run.vendor, Vendor::Google);
        assert_eq!(run.state, LeadState::Working);
        assert_eq!(run.model.as_deref(), Some("Gemini 4 Neon xhigh"));
        assert_eq!(run.activity.as_ref().map(|a| a.label.as_str()), Some("engine.rs 고치는 중"));

        let ask = scan.leads.iter().find(|l| l.id == "lead-ask").unwrap();
        assert_eq!(ask.state, LeadState::NeedsInput);

        let bg = scan.leads.iter().find(|l| l.id == "lead-bg").unwrap();
        assert_eq!(bg.state, LeadState::Working);

        assert_eq!(scan.dispatches.len(), 3);
        // COS P2 #8: killed=true takes precedence over RUNNING on subagents.
        let sw = scan.dispatches.iter().find(|x| x.id == "agy-sub/swarm-1").unwrap();
        assert_eq!(sw.state, DispatchState::Done);
        // COS P2 #8 & #10: nested child resolves root lead `lead-run` and IDLE+not_fully_idle=Running.
        let nested = scan.dispatches.iter().find(|x| x.id == "agy-sub/nested-1").unwrap();
        assert_eq!(nested.from_lead.as_deref(), Some("lead-run"));
        assert_eq!(nested.state, DispatchState::Running);
        // COS P2 #17: subagent without observed model yet gets `:unknown` key so Gemini quota is not guessed.
        assert_eq!(nested.dest.key, "sub:google:unknown");

        // COS P1 #3: When Antigravity.exe crashes, dead sessions become Vanished/Lost AND stay
        // latched even if Antigravity.exe restarts (or probe returns None) without fresh progress.
        let dead = reader.scan(now + 1_000, Some(AppLiveness::Dead));
        assert_eq!(dead.leads.iter().find(|l| l.id == "lead-run").unwrap().stop, Some(StopReason::Vanished));
        assert_eq!(dead.dispatches.iter().find(|x| x.id == "agy-sub/sub-1").unwrap().state, DispatchState::Lost);

        let probe_err = reader.scan(now + 2_000, None);
        assert_eq!(probe_err.leads.iter().find(|l| l.id == "lead-run").unwrap().stop, Some(StopReason::Vanished));

        let app_gen2 = Some(AppLiveness::Running { pid: 2000, created_ms: now + 4_000 });
        let restarted_no_progress = reader.scan(now + 5_000, app_gen2);
        assert_eq!(
            restarted_no_progress.leads.iter().find(|l| l.id == "lead-run").unwrap().stop,
            Some(StopReason::Vanished),
            "stale DB RUNNING row must not resurrect as Working on app restart without new progress"
        );
        assert_eq!(
            restarted_no_progress.dispatches.iter().find(|x| x.id == "agy-sub/sub-1").unwrap().state,
            DispatchState::Lost
        );

        // Even a fresh reader started AFTER crash+restart sees `last_act_ms < app.created_ms - 5s` as Vanished.
        let mut fresh_reader = AntigravityReader::new(d.path().to_path_buf());
        let after_restart = fresh_reader.scan(now + 10_000, Some(AppLiveness::Running { pid: 2000, created_ms: now + 8_000 }));
        assert_eq!(after_restart.leads.iter().find(|l| l.id == "lead-run").unwrap().stop, Some(StopReason::Vanished));
    }
}
