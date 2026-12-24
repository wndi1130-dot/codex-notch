//! Direct model workers that leave no `state/detach` record, and so never showed in Relay:
//!
//! * `ds-fast` (DeepSeek and the other models behind the same tool): `~/.claude/ds-worker/`
//!   `receipts/running/<pid>.json` while a run lives, `receipts/<KST day>/<id>.json` when a single
//!   run ends, `receipts/crashed/` when its process vanished, and `locks/outlock-*.lock`, which
//!   names the result file a swarm writes one row per finished task into.
//! * `oai-sol` (OpenAI API): `state/oai-sol/inflight/` and `ledger.jsonl`.
//! * `dot-worker` (personal Dot): `state/dot-worker/job-*/`.
//! * Vertex: the shared spending ledger, `state/vertex-ledger/VERTEX_사용장부.md`.
//!
//! Read only. The rule of `harness.rs` holds here too: a run is "running" only while its process
//! is seen alive, and a swarm task is "running" only after its own tool call was recorded.

use crate::files::{self, JsonRead, Stamp};
use crate::harness::RECENT_MS;
use crate::probe::{owner_of, run_liveness, same_process, Liveness, ProcessProbe};
use crate::state::{ActivityKind, Destination, Dispatch, DispatchState, Lane, Step};
use crate::text::{basename, norm_path, pretty_model, provider_label, short, title_case};
use crate::time::{filetime_to_ms, format_utc_sql, parse_iso_ms};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

pub const BUCKET_MS: i64 = 30 * 60_000;
pub const BUCKETS: usize = 24;
/// Finished runs stay in the side panel this long, like finished hand-offs on the map.
const SHOW_DONE_MS: i64 = 30 * 60_000;
const MAX_RUNS: usize = 8;
const MAX_TASKS: usize = 64;
const MAX_STEPS: usize = 5;
const CREATED_SLACK_MS: i64 = 2_000;
const TASK_FILE_MAX: u64 = 4 * 1024 * 1024;
const RESULT_FILE_MAX: u64 = 32 * 1024 * 1024;
/// A result file larger than this is read again at most every `RESULT_REREAD_MS`.
const RESULT_FILE_BIG: u64 = 1024 * 1024;
const RESULT_REREAD_MS: i64 = 5_000;
/// A record still unreadable this long after it was written is damaged, not being written.
const HALF_WRITTEN_MS: i64 = 60_000;
/// How many scans look for a swarm's task list or a run's calling session before giving up.
const LOOKUPS: u8 = 4;
/// A reservation in the Vertex ledger without its settlement is shown as waiting this long.
const VERTEX_OPEN_MS: i64 = 3 * 3_600_000;
/// `oai-sol` treats an in-flight record older than this as abandoned.
const API_STALE_MS: i64 = 60 * 60_000;
const DOT_STALE_MS: i64 = 45 * 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    /// Listed in the task file; nothing recorded about it yet.
    Waiting,
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FleetTask {
    pub id: String,
    pub label: Option<String>,
    pub state: TaskState,
    pub steps: Vec<Step>,
    pub turn: Option<u32>,
    pub max_turns: Option<u32>,
    pub elapsed_ms: Option<i64>,
    pub tokens: Option<u64>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FleetRun {
    /// Same id as the matching dispatch.
    pub id: String,
    pub dest_key: String,
    pub swarm: bool,
    pub title: String,
    pub model: String,
    pub provider: String,
    pub writes: bool,
    pub state: DispatchState,
    pub reason: Option<String>,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub max_turns: Option<u32>,
    /// None while the swarm's task list has not been found.
    pub total: Option<u32>,
    pub done: u32,
    pub failed: u32,
    pub tokens: Option<u64>,
    pub tasks: Vec<FleetTask>,
}

/// One worker lane over the last 12 hours.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LaneStat {
    pub lane: &'static str,
    pub runs: u32,
    pub running: u32,
    pub failed: u32,
    /// Median time of the finished runs. None when the lane's records carry no real run time.
    pub p50_ms: Option<i64>,
    pub tokens: Option<u64>,
    /// Runs started per half hour, oldest first.
    pub buckets: Vec<u16>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Fleet {
    pub runs: Vec<FleetRun>,
    pub lanes: Vec<LaneStat>,
    /// Start of the oldest bucket.
    pub since: i64,
    pub bucket_ms: i64,
    /// Goes up whenever anything above changed, so the engine need not hash it all.
    pub rev: u64,
}

/// One start-to-finish piece of work, whichever tool ran it.
#[derive(Debug, Clone, PartialEq)]
struct Row {
    run: FleetRun,
    lane: Lane,
    dest: Destination,
    effort: Option<String>,
    cwd: Option<String>,
    owner: Option<String>,
    /// Normalized prompt file: the same run started through `ds_worker.py` has a detach record too.
    prompt_file: Option<String>,
    /// First 16 hex digits of the prompt's SHA-256, from the live record.
    prompt_sha: Option<String>,
}

#[derive(Debug, Clone)]
struct Live {
    row: Row,
    pid: u32,
    created_ms: Option<i64>,
    stamp: Option<Stamp>,
    out_file: Option<PathBuf>,
    out_stamp: Option<Stamp>,
    out_read_at: i64,
    task_list: Option<Vec<Listed>>,
    results: HashMap<String, TaskResult>,
    /// Rows already in the result file when this run began: `--resume` keeps them, and their
    /// tokens belong to the earlier run.
    earlier: Option<HashMap<String, TaskResult>>,
    /// Newest tool calls per task, oldest first.
    steps: Vec<(String, Vec<Step>, Option<u32>)>,
    list_tries: u8,
    owner_tries: u8,
}

/// One line of a swarm's task file.
#[derive(Debug, Clone, Default, PartialEq)]
struct Listed {
    id: String,
    label: Option<String>,
    max_turns: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq)]
struct TaskResult {
    ok: bool,
    code: String,
    elapsed_ms: Option<i64>,
    tokens: u64,
    model: String,
    provider: String,
}

pub struct FleetReader {
    ds: PathBuf,
    state: PathBuf,
    live: HashMap<String, Live>,
    /// Runs that ended without a receipt of their own (every swarm), kept for 12 hours.
    ended: Vec<Row>,
    receipts: HashMap<PathBuf, Option<Row>>,
    receipt_dirs: HashMap<PathBuf, Option<i64>>,
    /// Receipt id → the id the run had while it was live, so the screen sees one run finish.
    renamed: HashMap<String, String>,
    api_stamp: Option<Stamp>,
    api: Vec<Row>,
    dot_seen: Option<i64>,
    dot_at: i64,
    dot: Vec<Row>,
    vertex_stamp: Option<Stamp>,
    vertex: Vec<Row>,
    /// Hashes of the prompt files detach runs name: a live run keeps only the hash of its own.
    prompt_hashes: HashMap<String, String>,
    /// Run id → the detach run that already stands for it on screen.
    covered: HashMap<String, String>,
    last: Fleet,
}

/// A `detach_run.py` run that names a prompt file: the file, when it started and its dispatch id.
pub type DetachPrompt = (String, i64, String);

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn n32(v: &Value) -> Option<u32> {
    v.as_u64().map(|n| n.min(u32::MAX as u64) as u32)
}

/// `hive3` → `hive`: the numbered keys of one provider are one destination.
fn provider_base(raw: &str) -> String {
    let base = raw.trim().to_lowercase();
    let base = base.trim_end_matches(|c: char| c.is_ascii_digit());
    if base.is_empty() { "auto".into() } else { base.to_string() }
}

/// `deepseek-ai/deepseek-v4.1-flash-1214` → "V4.1 Flash 1214", `zai-org/GLM-5.3-Flash:relay` →
/// "GLM 5.3 Flash", and the tool's own short names (`flash`, `pro`, `glm`).
pub fn model_label(raw: &str) -> String {
    let id = raw.trim().rsplit('/').next().unwrap_or("").split(':').next().unwrap_or("");
    let lower = id.to_lowercase();
    match lower.as_str() {
        "" => return "모델 미확인".into(),
        "flash" => return "V4.1 Flash".into(),
        "1214" | "1017" => return format!("V4.1 Flash {lower}"),
        "pro" => return "V4 Pro".into(),
        "mixed" => return "여러 모델".into(),
        _ => {}
    }
    let rest = lower.strip_prefix("deepseek-").unwrap_or(&lower);
    rest.split(['-', '_'])
        .filter(|p| !p.is_empty())
        .map(|p| match p {
            "glm" | "gpt" | "oss" => p.to_uppercase(),
            _ => title_case(p),
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn family(model: &str) -> String {
    let lower = model.to_lowercase();
    for (key, name) in [("glm", "GLM"), ("kimi", "Kimi"), ("qwen", "Qwen"), ("nemotron", "Nemotron"), ("luna", "Luna"), ("gpt-oss", "GPT OSS")] {
        if lower.contains(key) {
            return name.into();
        }
    }
    let own = lower.is_empty() || ["deepseek", "flash", "1214", "1017", "mixed"].iter().any(|k| lower.contains(k)) || lower == "pro";
    if own { "DeepSeek".into() } else { model_label(model).split(' ').next().unwrap_or("DeepSeek").to_string() }
}

fn ds_destination(provider: &str, model: &str) -> Destination {
    let base = provider_base(provider);
    let family = family(model);
    let place = if base == "auto" { "자동 선택".to_string() } else { provider_label(&base) };
    let key = if family == "DeepSeek" { format!("ds:{base}") } else { format!("ds:{base}:{}", family.to_lowercase()) };
    Destination { key, label: format!("{family} · {place}"), lane: Lane::DeepseekWorker, vendor: None, provider: Some(place) }
}

/// A tool call as the screen words it. Commands are recorded by program name only.
fn step_of(action: &Value) -> Option<Step> {
    let at = action["at_kst"].as_str().and_then(parse_iso_ms)?;
    let tool = action["tool"].as_str()?;
    let file = action["path"].as_str().map(basename).filter(|s| !s.is_empty());
    let named = |what: &str, alone: &str| match &file {
        Some(f) => format!("{} {what}", short(f, 28)),
        None => alone.to_string(),
    };
    let (kind, label) = match tool {
        "read_file" => (ActivityKind::Read, named("읽기", "파일 읽기")),
        "list_files" => (ActivityKind::Read, named("폴더 훑기", "폴더 훑기")),
        "grep_text" => (ActivityKind::Search, file.as_ref().map(|f| format!("{}에서 찾기", short(f, 28))).unwrap_or_else(|| "글 찾기".into())),
        "write_file" => (ActivityKind::Edit, named("쓰기", "파일 쓰기")),
        "append_file" => (ActivityKind::Edit, named("이어 쓰기", "이어 쓰기")),
        "edit_file" => (ActivityKind::Edit, named("고치기", "파일 고치기")),
        "run_bash" => {
            let shell = ["cd", "echo", "for", "do", "done", "if", "then", "fi", "mkdir", "import", "?"];
            let programs: Vec<&str> = action["programs"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
            let main = programs.iter().find(|p| !shell.contains(p)).or(programs.first());
            (ActivityKind::Test, main.map(|p| format!("{} 실행", short(p, 20))).unwrap_or_else(|| "명령 실행".into()))
        }
        // Several read-only calls sent together: the record names the tools, not the files.
        "parallel_readonly" => {
            let tools: Vec<&str> = action["tools"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
            let n = tools.len().max(action["batch_size"].as_u64().unwrap_or(0) as usize);
            match tools.first() {
                Some(&"grep_text") if tools.iter().all(|t| *t == "grep_text") => (ActivityKind::Search, format!("글 찾기 {n}건 함께")),
                Some(_) if tools.iter().all(|t| *t == "read_file") => (ActivityKind::Read, format!("파일 {n}개 함께 읽기")),
                _ => (ActivityKind::Read, format!("읽기 {n}건 함께")),
            }
        }
        other => (ActivityKind::Think, short(other, 24)),
    };
    Some(Step { kind, label, at })
}

fn push_step(steps: &mut Vec<Step>, step: Step) {
    if steps.last().is_some_and(|s| s.at > step.at || (s.at == step.at && s.label == step.label)) {
        return;
    }
    steps.push(step);
    if steps.len() > MAX_STEPS {
        steps.remove(0);
    }
}

/// Task id and a short label for each line of a swarm's task file. Prompts of one swarm often share
/// their opening lines, so the label is the first line that reads differently from every other task's
/// once cut to size. A task without one goes by its id.
fn parse_task_list(bytes: &[u8]) -> Option<Vec<Listed>> {
    let body = std::str::from_utf8(bytes).ok()?.trim_start_matches('\u{feff}');
    let values: Vec<Value> = if body.trim_start().starts_with('[') {
        serde_json::from_str(body).ok()?
    } else {
        body.lines().filter(|l| !l.trim().is_empty()).map(serde_json::from_str).collect::<Result<_, _>>().ok()?
    };
    let mut rows = Vec::new();
    for v in &values {
        rows.push((text(&v["id"])?, v["prompt"].as_str()?, n32(&v["max_turns"]).filter(|n| *n > 0)));
    }
    let lines: Vec<Vec<String>> = rows
        .iter()
        .map(|(_, p, _)| p.lines().map(|l| l.trim().trim_start_matches(['#', '-', '*']).trim()).filter(|l| !l.is_empty()).take(24).map(|l| short(l, 44)).collect())
        .collect();
    let mut seen: HashMap<(usize, &str), usize> = HashMap::new();
    for (i, l) in lines.iter().flat_map(|mine| mine.iter().enumerate()) {
        *seen.entry((i, l)).or_default() += 1;
    }
    let labels: Vec<Option<String>> = lines.iter().map(|mine| mine.iter().enumerate().find(|(i, l)| seen[&(*i, l.as_str())] == 1).map(|(_, l)| l.clone())).collect();
    Some(rows.into_iter().zip(labels).map(|((id, _, max_turns), label)| Listed { id, label, max_turns }).collect())
}

/// The swarm's record keeps only a hash of its task file. The file is found by that hash next to
/// the result file or in the working folder, never guessed by name.
fn find_task_list(sha16: &str, dirs: &[PathBuf]) -> Option<Vec<Listed>> {
    if sha16.len() != 16 {
        return None;
    }
    for dir in dirs {
        let Ok(rd) = std::fs::read_dir(dir) else { continue };
        let found = rd.flatten().take(400).map(|e| (e.path(), e)).filter(|(p, _)| p.extension().is_some_and(|x| ["jsonl", "json", "ndjson", "txt"].iter().any(|k| x == *k))).take(40).find_map(|(p, e)| {
            if e.metadata().ok()?.len() > TASK_FILE_MAX {
                return None;
            }
            let bytes = std::fs::read(&p).ok()?;
            (self::sha16(&bytes) == sha16).then(|| parse_task_list(&bytes)).flatten()
        });
        if found.is_some() {
            return found;
        }
    }
    None
}

/// `ds-fast` keeps only these characters of a task id in its progress record.
fn record_id(id: &str) -> String {
    id.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')).take(64).collect()
}

/// The rows a swarm has written so far, one per finished task; answers are not kept.
fn read_results(path: &Path) -> HashMap<String, TaskResult> {
    let mut out = HashMap::new();
    let Ok(bytes) = std::fs::read(path) else { return out };
    for line in bytes.split(|b| *b == b'\n').filter(|l| !l.is_empty()) {
        let Ok(v) = serde_json::from_slice::<Value>(line) else { continue };
        let Some(id) = text(&v["id"]) else { continue };
        out.insert(
            id,
            TaskResult {
                ok: v["status"] == "ok",
                code: text(&v["code"]).unwrap_or_default(),
                elapsed_ms: v["elapsed_ms"].as_f64().map(|m| m as i64),
                tokens: v["output_tokens"].as_u64().unwrap_or(0),
                model: text(&v["model"]).unwrap_or_default(),
                provider: text(&v["provider"]).unwrap_or_default(),
            },
        );
    }
    out
}

/// `F-NETWORK` and its kind in words. The code stays readable for the ones without a word.
fn fail_words(code: &str) -> String {
    match code {
        "F-PROVIDER" => "제공처 오류".into(),
        "F-BUDGET" => "잔액 부족".into(),
        "F-TIMEOUT" => "시간 초과".into(),
        "F-NETWORK" => "연결 실패".into(),
        "F-PARTIAL" => "일부만 끝남".into(),
        "F-DENIED" => "권한 거절".into(),
        "F-BUSY" => "폴더 사용 중".into(),
        "F-INPUT" => "입력 오류".into(),
        "" => "원인 미확인".into(),
        c => c.to_string(),
    }
}

/// A run seen live (or just ended) and a receipt that can be its own.
fn same_run(seen: &Row, receipt: &Row) -> bool {
    !seen.run.swarm
        && seen.lane == Lane::DeepseekWorker
        && (seen.run.started_at - receipt.run.started_at).abs() <= 3_000
        && seen.cwd.as_deref().map(norm_path) == receipt.cwd.as_deref().map(norm_path)
}

fn sha16(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

fn day_folder(now: i64) -> String {
    format_utc_sql(now + 9 * 3_600_000).chars().take(10).filter(char::is_ascii_digit).collect()
}

fn project_of(cwd: &str) -> String {
    short(&basename(cwd.trim_end_matches(['/', '\\'])), 30)
}

impl Live {
    fn parse(v: &Value, stem: &str) -> Option<Live> {
        let pid = v["pid"].as_u64().or_else(|| stem.parse().ok())? as u32;
        let started = v["started_kst"].as_str().and_then(parse_iso_ms)?;
        let swarm = v["subcommand"] == "swarm";
        let raw_model = text(&v["model"]).unwrap_or_default();
        let provider = text(&v["provider"]).unwrap_or_else(|| "auto".into());
        let cwd = text(&v["cwd"]);
        let project = cwd.as_deref().map(project_of).filter(|p| !p.is_empty());
        let kind = if swarm { "스웜" } else { "작업" };
        let dest = ds_destination(&provider, &raw_model);
        let run = FleetRun {
            id: format!("ds-fast/{pid}-{started}"),
            dest_key: dest.key.clone(),
            swarm,
            title: project.map(|p| format!("{p} · {kind}")).unwrap_or_else(|| format!("딥시크 {kind}")),
            model: model_label(&raw_model),
            provider: dest.provider.clone().unwrap_or_default(),
            writes: v["mode"] == "write",
            state: DispatchState::Running,
            reason: None,
            started_at: started,
            ended_at: None,
            max_turns: n32(&v["max_turns"]).filter(|n| *n > 0),
            total: None,
            done: 0,
            failed: 0,
            tokens: None,
            tasks: Vec::new(),
        };
        Some(Live {
            row: Row { run, lane: Lane::DeepseekWorker, dest, effort: None, cwd, owner: None, prompt_file: None, prompt_sha: text(&v["prompt_sha256_16"]) },
            pid,
            created_ms: text(&v["proc_created_100ns"]).and_then(|t| t.parse::<u64>().ok()).map(filetime_to_ms),
            stamp: None,
            out_file: None,
            out_stamp: None,
            out_read_at: 0,
            task_list: None,
            results: HashMap::new(),
            earlier: None,
            steps: Vec::new(),
            list_tries: 0,
            owner_tries: 0,
        })
    }

    /// Takes in the newest tool calls of the record.
    fn absorb(&mut self, v: &Value) {
        let mut take = |id: &str, action: &Value| {
            let Some(step) = step_of(action) else { return };
            let turn = n32(&action["turn"]);
            match self.steps.iter_mut().find(|(t, _, _)| t == id) {
                Some((_, steps, t)) => {
                    push_step(steps, step);
                    *t = turn.or(*t);
                }
                None => self.steps.push((id.to_string(), vec![step], turn)),
            }
        };
        if let Some(map) = v["by_task"].as_object() {
            for (id, action) in map {
                take(id, action);
            }
        } else if !self.row.run.swarm {
            take("", &v["last_action"]);
        }
    }

    fn liveness(&self, probe: &dyn ProcessProbe) -> Liveness {
        match self.created_ms {
            Some(c) => same_process(probe, self.pid, c, CREATED_SLACK_MS),
            None => run_liveness(probe, &[self.pid], Some(self.row.run.started_at)),
        }
    }

    fn look_up_files(&mut self, ds: &Path, now: i64) {
        if !self.row.run.swarm {
            return;
        }
        if self.out_file.is_none() {
            let Ok(rd) = std::fs::read_dir(ds.join("locks")) else { return };
            self.out_file = rd.flatten().filter(|e| e.file_name().to_string_lossy().starts_with("outlock-")).find_map(|e| {
                let v = files::read_json(&e.path()).ok()?;
                let at = v["started"].as_str().and_then(parse_iso_ms)?;
                let mine = v["pid"].as_u64() == Some(self.pid as u64) && at >= self.row.run.started_at - 5_000;
                mine.then(|| text(&v["out_file"]).map(PathBuf::from)).flatten()
            });
        }
        // The lock appears only after the run has its folders to itself, which can take minutes:
        // looking before that costs one try, not all of them.
        let tries = if self.out_file.is_some() { LOOKUPS } else { 1 };
        if self.task_list.is_none() && self.list_tries < tries {
            self.list_tries += 1;
            let mut dirs: Vec<PathBuf> = self.out_file.iter().filter_map(|p| p.parent().map(Path::to_path_buf)).collect();
            dirs.extend(self.row.cwd.iter().map(PathBuf::from));
            self.task_list = find_task_list(self.row.prompt_sha.as_deref().unwrap_or(""), &dirs);
        }
        let big = self.out_stamp.is_some_and(|s| s.len > RESULT_FILE_BIG);
        if !big || (now - self.out_read_at).abs() >= RESULT_REREAD_MS {
            self.out_read_at = now;
            self.read_new_results();
        }
    }

    fn read_new_results(&mut self) {
        let Some(path) = &self.out_file else { return };
        let stamp = files::stamp(path);
        // A result file from before this run is the previous answer until the swarm rewrites it.
        let readable = stamp.is_some_and(|s| s.len <= RESULT_FILE_MAX);
        let fresh = readable && stamp.is_some_and(|s| s.mtime_ms >= self.row.run.started_at - 1_000);
        if self.earlier.is_none() {
            self.earlier = Some(if readable && !fresh { read_results(path) } else { HashMap::new() });
        }
        if !fresh || stamp == self.out_stamp {
            return;
        }
        self.results = read_results(path);
        self.out_stamp = stamp;
    }

    fn task(&self, listed: &Listed) -> FleetTask {
        let (id, short_id) = (listed.id.as_str(), record_id(&listed.id));
        let seen = self.steps.iter().find(|(t, _, _)| t == id || (!short_id.is_empty() && *t == short_id));
        let mut task = FleetTask {
            id: id.to_string(),
            label: listed.label.clone(),
            state: if seen.is_some() { TaskState::Running } else { TaskState::Waiting },
            steps: seen.map(|(_, s, _)| s.clone()).unwrap_or_default(),
            turn: seen.and_then(|(_, _, t)| *t),
            max_turns: listed.max_turns.or(self.row.run.max_turns),
            elapsed_ms: None,
            tokens: None,
            reason: None,
        };
        if let Some(r) = self.results.get(id) {
            task.state = if r.ok { TaskState::Done } else { TaskState::Failed };
            task.elapsed_ms = r.elapsed_ms;
            task.tokens = Some(r.tokens).filter(|t| *t > 0);
            task.reason = (!r.ok).then(|| fail_words(&r.code));
        }
        task
    }

    /// Rebuilds the run's tasks and counts from what is known now.
    fn refresh(&mut self) {
        if !self.row.run.swarm {
            self.row.run.tasks = self.steps.first().map(|_| self.task(&Listed::default())).into_iter().collect();
            return;
        }
        let mut order: Vec<Listed> = self.task_list.clone().unwrap_or_default();
        if self.task_list.is_none() {
            // The progress record shortens ids, the result file does not: one task, not two.
            let ended: HashSet<String> = self.results.keys().map(|id| record_id(id)).collect();
            let moving = self.steps.iter().map(|(id, _, _)| id).filter(|id| !ended.contains(*id)).cloned();
            let mut extra: Vec<String> = moving.chain(self.results.keys().cloned()).collect();
            extra.sort();
            extra.dedup();
            order.extend(extra.into_iter().map(|id| Listed { id, ..Listed::default() }));
        }
        let mut tasks: Vec<FleetTask> = order.iter().map(|l| self.task(l)).collect();
        let count = |s: TaskState| tasks.iter().filter(|t| t.state == s).count() as u32;
        let (done, failed) = (count(TaskState::Done), count(TaskState::Failed));
        // A long swarm: what is moving first, then what is still to come, then what ended.
        if tasks.len() > MAX_TASKS {
            tasks.sort_by_key(|t| match t.state {
                TaskState::Running => 0,
                TaskState::Failed => 1,
                TaskState::Waiting => 2,
                TaskState::Done => 3,
            });
            tasks.truncate(MAX_TASKS);
        }
        let run = &mut self.row.run;
        (run.done, run.failed) = (done, failed);
        run.total = self.task_list.as_ref().map(|l| l.len() as u32);
        let mine = |id: &String, r: &TaskResult| {
            self.earlier.as_ref().and_then(|e| e.get(id)) != Some(r) && self.task_list.as_ref().is_none_or(|l| l.iter().any(|t| t.id == *id))
        };
        run.tokens = Some(self.results.iter().filter(|(id, r)| mine(id, r)).map(|(_, r)| r.tokens).sum::<u64>()).filter(|t| *t > 0);
        run.tasks = tasks;
        // The first answers tell which model and provider an "auto" swarm really got.
        if let Some(r) = self.results.values().find(|r| r.ok && !r.model.is_empty()) {
            run.model = model_label(&r.model);
            if self.row.dest.key.starts_with("ds:auto") && !r.provider.is_empty() {
                self.row.dest = ds_destination(&r.provider, &r.model);
                run.provider = self.row.dest.provider.clone().unwrap_or_default();
                run.dest_key = self.row.dest.key.clone();
            }
        }
    }

    /// The record is gone: a normal end, since a crashed run's record is moved to `crashed/`.
    fn finish(mut self, now: i64, crashed: bool) -> Row {
        self.read_new_results();
        self.refresh();
        let run = &mut self.row.run;
        let last = self.out_stamp.map(|s| s.mtime_ms).filter(|m| *m >= run.started_at);
        run.ended_at = Some(if crashed { run.ended_at.unwrap_or(now) } else if run.swarm { last.unwrap_or(now) } else { now }.min(now));
        let known = run.done + run.failed;
        let open = run.tasks.iter().filter(|t| matches!(t.state, TaskState::Running | TaskState::Waiting)).count() as u32;
        let all = run.total.unwrap_or(known + open);
        (run.state, run.reason) = if crashed {
            (DispatchState::Lost, Some("끝 기록 없이 프로세스가 사라짐".into()))
        } else if !run.swarm {
            (DispatchState::Failed, Some("영수증 없이 끝남".into()))
        } else if known == 0 {
            (DispatchState::Failed, Some("결과 없이 끝남".into()))
        } else if run.failed > 0 || known < all {
            (DispatchState::Failed, Some(format!("{all}건 중 {}건 못 끝냄", all - run.done.min(all))))
        } else {
            // Every answer is good, but whether all tasks answered is not known without the list.
            (DispatchState::Done, run.total.is_none().then(|| "전체 갈래 수 미확인".to_string()))
        };
        for t in &mut run.tasks {
            if matches!(t.state, TaskState::Running | TaskState::Waiting) {
                t.state = TaskState::Failed;
                t.reason = Some("결과 없음".into());
            }
        }
        self.row
    }
}

/// One finished single run, from its receipt (`ds_fast.receipt/1` or the older `ds_worker.receipt/1`).
fn parse_receipt(v: &Value) -> Option<Row> {
    let id = text(&v["invocation_id"])?;
    let time = |kst: &str, utc: &str| v[kst].as_str().or(v[utc].as_str()).and_then(parse_iso_ms);
    let started = time("started_kst", "started_utc")?;
    let ended = time("ended_kst", "ended_utc");
    let provider = text(&v["provider"]).or_else(|| text(&v["provider"]["name"])).unwrap_or_default();
    let raw_model = text(&v["model"]).or_else(|| text(&v["model_alias"])).unwrap_or_default();
    let code = text(&v["code"]).unwrap_or_default();
    let cwd = text(&v["cwd"]);
    let dest = ds_destination(&provider, &raw_model);
    let state = match code.as_str() {
        "OK" => DispatchState::Done,
        "F-BUDGET" => DispatchState::QuotaStopped,
        _ => DispatchState::Failed,
    };
    let prompt = text(&v["prompt_source"]).and_then(|s| s.strip_prefix("file:").map(str::to_string)).or_else(|| text(&v["prompt"]["path"]));
    let run = FleetRun {
        id: format!("ds-fast/{id}"),
        dest_key: dest.key.clone(),
        swarm: false,
        title: cwd.as_deref().map(project_of).filter(|p| !p.is_empty()).map(|p| format!("{p} · 작업")).unwrap_or_else(|| "딥시크 작업".into()),
        model: model_label(&raw_model),
        provider: dest.provider.clone().unwrap_or_default(),
        writes: v["mode"] == "write",
        state,
        reason: (state != DispatchState::Done).then(|| fail_words(&code)),
        started_at: started,
        ended_at: ended.map(|e| e.max(started)),
        max_turns: n32(&v["max_turns"]),
        total: None,
        done: u32::from(state == DispatchState::Done),
        failed: u32::from(state != DispatchState::Done),
        tokens: v["usage"]["output_tokens"].as_u64().or_else(|| v["attempts"][0]["usage"]["output_tokens"].as_u64()).filter(|t| *t > 0),
        tasks: Vec::new(),
    };
    Some(Row { run, lane: Lane::DeepseekWorker, dest, effort: text(&v["effort"]), cwd, owner: None, prompt_file: prompt.map(|p| norm_path(&p)), prompt_sha: None })
}

/// A row of a lane that has no steps to show: OpenAI API, Dot, Vertex.
#[allow(clippy::too_many_arguments)]
fn plain_row(id: String, lane: Lane, dest: Destination, title: String, model: String, state: DispatchState, reason: Option<String>, started_at: i64, ended_at: Option<i64>) -> Row {
    let run = FleetRun {
        id,
        dest_key: dest.key.clone(),
        swarm: false,
        title,
        model,
        provider: String::new(),
        writes: false,
        state,
        reason,
        started_at,
        ended_at,
        max_turns: None,
        total: None,
        done: u32::from(state == DispatchState::Done),
        failed: u32::from(state.is_terminal() && state != DispatchState::Done),
        tokens: None,
        tasks: Vec::new(),
    };
    Row { run, lane, dest, effort: None, cwd: None, owner: None, prompt_file: None, prompt_sha: None }
}

fn api_destination(model: &str) -> Destination {
    let label = if model.is_empty() { "OpenAI API".to_string() } else { format!("{} · API", pretty_model(model)) };
    // No vendor: the Codex plan's percentages say nothing about API credit.
    Destination { key: format!("oai:{}", model.to_lowercase()), label, lane: Lane::OpenaiApi, vendor: None, provider: None }
}

fn parse_api_line(v: &Value) -> Option<Row> {
    if v["kind"] != "ask" {
        return None;
    }
    let ended = v["ts_ms"].as_i64()?;
    let started = ended - v["elapsed_ms"].as_i64().unwrap_or(0).max(0);
    let model = text(&v["model"]).unwrap_or_default();
    let code = text(&v["state"]).unwrap_or_default();
    let ok = v["exit_code"].as_i64() == Some(0);
    let state = if ok {
        DispatchState::Done
    } else if code.contains("BUDGET") {
        DispatchState::QuotaStopped
    } else {
        DispatchState::Failed
    };
    let title = text(&v["project"]).map(|p| short(&p, 30)).unwrap_or_else(|| "OpenAI API".into());
    let mut row = plain_row(
        format!("oai-sol/{}", text(&v["id"])?),
        Lane::OpenaiApi,
        api_destination(&model),
        title,
        pretty_model(&model),
        state,
        (!ok).then(|| fail_words(&code)),
        started,
        Some(ended),
    );
    row.effort = text(&v["effort"]);
    row.run.tokens = v["output_tokens"].as_u64().filter(|t| *t > 0);
    Some(row)
}

/// `2026-12-23 19:46 | 예약 | <id> | ₩3,000 | <what> (Claude eea78d96)`; the amount may stand anywhere.
struct VertexLine<'a> {
    at: i64,
    kind: &'a str,
    id: &'a str,
    words: String,
}

fn vertex_line(line: &str) -> Option<VertexLine<'_>> {
    let cols: Vec<&str> = line.trim().trim_matches('|').split('|').map(str::trim).collect();
    let (when, kind, id) = (cols.first()?, *cols.get(1)?, *cols.get(2)?);
    if !matches!(kind, "예약" | "정산") || id.is_empty() || id == "-" {
        return None;
    }
    let (day, clock) = when.split_once(' ')?;
    let at = parse_iso_ms(&format!("{day}T{clock}:00+09:00"))?;
    let words = cols[3..].iter().filter(|c| !c.starts_with('₩')).copied().collect::<Vec<_>>().join(" · ");
    Some(VertexLine { at, kind, id, words })
}

/// First eight characters of the session a ledger line names, e.g. `(Claude 9a78dc2f)`.
fn named_session(words: &str) -> Option<&str> {
    let rest = &words[words.rfind("Claude ")? + "Claude ".len()..];
    let end = rest.find(|c: char| !c.is_ascii_hexdigit()).unwrap_or(rest.len());
    (end >= 8).then(|| &rest[..end])
}

fn parse_vertex(body: &str, now: i64) -> Vec<Row> {
    let mut open: HashMap<&str, VertexLine> = HashMap::new();
    let mut out = Vec::new();
    let mut add = |start: &VertexLine, end: Option<&VertexLine>| {
        let words = [&start.words, end.map(|e| &e.words).unwrap_or(&start.words)];
        let model = words.iter().flat_map(|w| w.split([' ', ',', '(', ')'])).find(|w| w.starts_with("gemini-")).unwrap_or("");
        let label = if model.is_empty() { "Vertex".to_string() } else { format!("{} · Vertex", pretty_model(model)) };
        let dest = Destination { key: format!("vertex:{model}"), label, lane: Lane::Vertex, vendor: None, provider: None };
        let (state, reason) = match end {
            Some(_) => (DispatchState::Done, None),
            None => (DispatchState::Queued, Some("예약됨 · 정산 전".to_string())),
        };
        let title = short(start.words.split(" · ").find(|w| !w.starts_with("gemini-")).unwrap_or(start.id), 40);
        let mut row = plain_row(format!("vertex/{}", start.id), Lane::Vertex, dest, title, pretty_model(model), state, reason, start.at, end.map(|e| e.at.max(start.at)));
        // Only the session's first letters are known; the engine completes them.
        row.owner = named_session(&start.words).map(str::to_string);
        out.push(row);
    };
    for line in body.lines().filter_map(vertex_line) {
        if line.kind == "예약" {
            open.insert(line.id, line);
        } else if let Some(start) = open.remove(line.id) {
            if line.at >= now - RECENT_MS {
                add(&start, Some(&line));
            }
        }
    }
    for start in open.values().filter(|l| l.at >= now - VERTEX_OPEN_MS && l.at <= now + 60_000) {
        add(start, None);
    }
    out
}

impl FleetReader {
    pub fn new(home: &Path, harness_root: &Path) -> Self {
        Self {
            ds: home.join(".claude").join("ds-worker"),
            state: harness_root.join("state"),
            live: HashMap::new(),
            ended: Vec::new(),
            receipts: HashMap::new(),
            receipt_dirs: HashMap::new(),
            renamed: HashMap::new(),
            api_stamp: None,
            api: Vec::new(),
            dot_seen: None,
            dot_at: 0,
            dot: Vec::new(),
            vertex_stamp: None,
            vertex: Vec::new(),
            prompt_hashes: HashMap::new(),
            covered: HashMap::new(),
            last: Fleet::default(),
        }
    }

    /// Reads what changed. Cheap enough for every tick: one small folder listing while nothing runs.
    /// `owners` maps live session processes to their session ids.
    pub fn scan(&mut self, now: i64, probe: &dyn ProcessProbe, owners: &HashMap<u32, String>) {
        self.scan_running(now, probe, owners);
        self.scan_receipts(now);
        self.scan_api(now, probe, owners);
        self.scan_dot(now);
        self.scan_vertex(now);
        self.ended.retain(|r| r.run.started_at > now - RECENT_MS);
    }

    fn scan_running(&mut self, now: i64, probe: &dyn ProcessProbe, owners: &HashMap<u32, String>) {
        let mut present = HashSet::new();
        let dir = self.ds.join("receipts").join("running");
        // An unreadable folder says nothing about the runs in it; a missing one means there are none.
        let listed = match std::fs::read_dir(&dir) {
            Ok(rd) => rd.flatten().map(|e| (e.path(), files::entry_stamp(&e))).collect(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(_) => return,
        };
        for (path, stamp) in listed {
            if path.extension().is_none_or(|x| x != "json") {
                continue;
            }
            let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            // A finished run whose record could not be deleted says so itself.
            if path.with_extension("done").exists() {
                continue;
            }
            present.insert(stem.clone());
            let changed = self.live.get(&stem).is_none_or(|l| l.stamp != stamp);
            // A record that cannot be read right now changes nothing, but its run is still checked below.
            let read = if changed { files::read_json(&path).ok() } else { None };
            if read.as_ref().is_some_and(|v| v["finished"] == true) {
                present.remove(&stem);
                continue;
            }
            if let Some((v, fresh)) = read.and_then(|v| Live::parse(&v, &stem).map(|l| (v, l))) {
                // A pid used again is another run: close the old one first.
                if self.live.get(&stem).is_some_and(|l| l.row.run.id != fresh.row.run.id) {
                    self.close(&stem, now);
                }
                let live = self.live.entry(stem.clone()).or_insert(fresh);
                live.absorb(&v);
                live.stamp = stamp;
            }
            let Some(live) = self.live.get_mut(&stem) else { continue };
            // A run that began after this round's clock was read may be missing from the round's
            // process list too: the next round decides. Records keep whole seconds only.
            let dead = live.row.run.started_at + 1_000 <= now && live.liveness(probe) == Liveness::Dead;
            live.look_up_files(&self.ds, now);
            live.refresh();
            // A dead run's pid may already belong to somebody else's process.
            if !dead && live.row.owner.is_none() && live.owner_tries < LOOKUPS && !owners.is_empty() {
                live.owner_tries += 1;
                live.row.owner = owner_of(&probe.parents(), live.pid, owners);
            }
            let run = &mut live.row.run;
            (run.state, run.reason, run.ended_at) = if dead {
                (DispatchState::Lost, Some("끝 기록 없이 프로세스가 사라짐".into()), Some(run.ended_at.unwrap_or(now)))
            } else {
                (DispatchState::Running, None, None)
            };
        }
        let gone: Vec<String> = self.live.keys().filter(|k| !present.contains(*k)).cloned().collect();
        for stem in gone {
            self.close(&stem, now);
        }
    }

    fn close(&mut self, stem: &str, now: i64) {
        let Some(live) = self.live.remove(stem) else { return };
        if self.settled(&live.row) {
            return;
        }
        let crashed = live.row.run.state == DispatchState::Lost || self.moved_to_crashed(live.pid, live.row.run.started_at);
        self.ended.push(live.finish(now, crashed));
    }

    /// A run whose record outlived its process although its receipt says how it ended.
    fn settled(&self, seen: &Row) -> bool {
        let taken: HashSet<&String> = self.renamed.values().collect();
        seen.run.state == DispatchState::Lost && self.receipts.values().flatten().any(|r| !taken.contains(&r.run.id) && same_run(seen, r))
    }

    fn moved_to_crashed(&self, pid: u32, started: i64) -> bool {
        let Ok(rd) = std::fs::read_dir(self.ds.join("receipts").join("crashed")) else { return false };
        let tail = format!("-{pid}");
        rd.flatten().any(|e| {
            let p = e.path();
            p.file_stem().is_some_and(|s| s.to_string_lossy().contains(&tail))
                && files::read_json(&p).ok().and_then(|v| v["started_kst"].as_str().and_then(parse_iso_ms)) == Some(started)
        })
    }

    fn scan_receipts(&mut self, now: i64) {
        let root = self.ds.join("receipts");
        let mut days: Vec<PathBuf> = [now, now - RECENT_MS].iter().map(|t| root.join(day_folder(*t))).collect();
        days.dedup();
        for day in &days {
            let stamp = files::mtime_ms(day);
            if stamp.is_none() || self.receipt_dirs.get(day) == Some(&stamp) {
                continue;
            }
            let Ok(rd) = std::fs::read_dir(day) else { continue };
            let mut complete = true;
            for e in rd.flatten() {
                let path = e.path();
                if path.extension().is_none_or(|x| x != "json") || self.receipts.contains_key(&path) {
                    continue;
                }
                match files::read_json(&path) {
                    JsonRead::Ok(v) => {
                        let row = parse_receipt(&v);
                        // The receipt is written a moment before the run's own record goes away: it
                        // waits for that, or one run would show twice.
                        if row.as_ref().is_some_and(|r| self.live.values().any(|l| l.row.run.state == DispatchState::Running && same_run(&l.row, r))) {
                            complete = false;
                            continue;
                        }
                        let row = row.map(|r| self.claim(r));
                        self.receipts.insert(path, row);
                    }
                    JsonRead::Corrupt if files::mtime_ms(&path).is_some_and(|m| now - m > HALF_WRITTEN_MS) => {
                        self.receipts.insert(path, None);
                    }
                    _ => complete = false,
                }
            }
            if complete {
                self.receipt_dirs.insert(day.clone(), stamp);
            }
        }
        self.receipt_dirs.retain(|d, _| days.contains(d));
        self.receipts.retain(|p, r| p.parent().is_some_and(|d| days.iter().any(|x| x == d)) && r.as_ref().is_none_or(|r| r.run.started_at > now - 2 * RECENT_MS));
        let names: HashSet<&String> = self.receipts.values().flatten().map(|r| &r.run.id).collect();
        self.renamed.retain(|_, live_id| names.contains(live_id));
    }

    /// The run this receipt belongs to was on screen under its process id a moment ago: the receipt
    /// takes over that id, its steps and its calling session.
    fn claim(&mut self, mut receipt: Row) -> Row {
        let fits: Vec<usize> = (0..self.ended.len()).filter(|i| same_run(&self.ended[*i], &receipt)).collect();
        // Several runs of one folder can start in the same second: the prompt tells them apart, and
        // failing that the time they ended.
        let sha = if fits.len() > 1 { receipt.prompt_file.as_deref().and_then(|p| std::fs::read(p).ok()).map(|b| sha16(&b)) } else { None };
        let by_prompt = fits.iter().copied().find(|i| sha.is_some() && self.ended[*i].prompt_sha == sha);
        let gap = |i: &usize| (self.ended[*i].run.ended_at.unwrap_or(0) - receipt.run.ended_at.unwrap_or(0)).abs();
        if let Some(i) = by_prompt.or_else(|| fits.iter().copied().min_by_key(gap)) {
            let seen = self.ended.remove(i);
            self.renamed.insert(receipt.run.id.clone(), seen.run.id.clone());
            receipt.run.id = seen.run.id;
            receipt.owner = seen.owner;
            receipt.run.tasks = seen.run.tasks;
            for t in &mut receipt.run.tasks {
                t.state = if receipt.run.state == DispatchState::Done { TaskState::Done } else { TaskState::Failed };
                t.reason.clone_from(&receipt.run.reason);
                t.elapsed_ms = receipt.run.ended_at.map(|e| e - receipt.run.started_at);
            }
        }
        receipt
    }

    fn scan_api(&mut self, now: i64, probe: &dyn ProcessProbe, owners: &HashMap<u32, String>) {
        let root = self.state.join("oai-sol");
        let ledger = root.join("ledger.jsonl");
        let stamp = files::stamp(&ledger);
        let known: HashMap<String, Row> = self.api.drain(..).map(|r| (r.run.id.clone(), r)).collect();
        if stamp != self.api_stamp {
            self.api_stamp = stamp;
            let mut tail = files::JsonlTail::new(ledger, Some(1024 * 1024));
            self.api = tail.poll().lines.iter().filter_map(parse_api_line).filter(|r| r.run.started_at > now - RECENT_MS).collect();
            for r in &mut self.api {
                r.owner = known.get(&r.run.id).and_then(|k| k.owner.clone());
            }
        } else {
            self.api = known.values().filter(|r| r.run.state.is_terminal() && r.run.started_at > now - RECENT_MS).cloned().collect();
        }
        let Ok(rd) = std::fs::read_dir(root.join("inflight")) else { return };
        for e in rd.flatten() {
            let Some(v) = files::read_json(&e.path()).ok() else { continue };
            let (Some(id), Some(at)) = (text(&v["id"]), v["ts_ms"].as_i64()) else { continue };
            let id = format!("oai-sol/{id}");
            if now - at > API_STALE_MS || self.api.iter().any(|r| r.run.id == id) {
                continue;
            }
            let pid = id.rsplit('_').next().and_then(|p| p.parse::<u32>().ok());
            if pid.is_some_and(|p| run_liveness(probe, &[p], Some(at)) == Liveness::Dead) {
                continue;
            }
            let title = text(&v["project"]).map(|p| short(&p, 30)).unwrap_or_else(|| "OpenAI API".into());
            let model = text(&v["model"]).unwrap_or_default();
            let mut row = plain_row(id.clone(), Lane::OpenaiApi, api_destination(&model), title, pretty_model(&model), DispatchState::Running, None, at, None);
            row.owner = match known.get(&id) {
                Some(k) => k.owner.clone(),
                None => pid.filter(|_| !owners.is_empty()).and_then(|p| owner_of(&probe.parents(), p, owners)),
            };
            self.api.push(row);
        }
    }

    fn scan_dot(&mut self, now: i64) {
        let root = self.state.join("dot-worker");
        let stamp = files::mtime_ms(&root);
        let open = self.dot.iter().any(|r| !r.run.state.is_terminal());
        let wait = if open { 2_000 } else { 30_000 };
        if stamp == self.dot_seen && (now - self.dot_at).abs() < wait {
            return;
        }
        (self.dot_seen, self.dot_at) = (stamp, now);
        self.dot = files::recent_dirs(&root, now - RECENT_MS)
            .into_iter()
            .filter_map(|(dir, _)| {
                let name = dir.file_name()?.to_string_lossy().strip_prefix("job-")?.to_string();
                let sent = files::read_json(&dir.join("submitted.json")).ok()?["submitted_ms"].as_i64()?;
                let session = files::read_json(&dir.join("session.json")).ok();
                let replied = files::mtime_ms(&dir.join("reply.json"));
                let ended = replied.or_else(|| session.as_ref().and_then(|_| files::mtime_ms(&dir.join("session.json"))));
                let (state, reason) = match (&session, replied) {
                    (Some(s), _) if s["ok"] == true => (DispatchState::Done, None),
                    (Some(s), _) => (DispatchState::Failed, Some(text(&s["reason"]).map(|r| short(&r, 40)).unwrap_or_else(|| "실패".into()))),
                    (None, Some(_)) => (DispatchState::Done, None),
                    (None, None) if now - sent <= DOT_STALE_MS => (DispatchState::Running, None),
                    (None, None) => (DispatchState::Lost, Some("답이 오지 않음".into())),
                };
                let dest = Destination { key: "dot".into(), label: "개인 닷".into(), lane: Lane::DotWorker, vendor: None, provider: None };
                let end = state.is_terminal().then(|| ended.unwrap_or(sent + DOT_STALE_MS).max(sent));
                Some(plain_row(format!("dot-worker/{name}"), Lane::DotWorker, dest, short(&name, 40), "닷".into(), state, reason, sent, end))
            })
            .collect();
    }

    fn scan_vertex(&mut self, now: i64) {
        let path = self.state.join("vertex-ledger").join("VERTEX_사용장부.md");
        let stamp = files::stamp(&path);
        if stamp != self.vertex_stamp {
            self.vertex_stamp = stamp;
            self.vertex = parse_vertex(&files::read_tail_text(&path, 128 * 1024), now);
        }
        self.vertex.retain(|r| match r.run.state {
            DispatchState::Queued => r.run.started_at >= now - VERTEX_OPEN_MS,
            _ => r.run.ended_at.unwrap_or(r.run.started_at) >= now - RECENT_MS,
        });
    }

    fn rows(&self) -> impl Iterator<Item = &Row> {
        let live = self.live.values().map(|l| &l.row).filter(|r| !self.settled(r));
        live.chain(&self.ended).chain(self.receipts.values().flatten()).chain(&self.api).chain(&self.dot).chain(&self.vertex)
    }

    /// Every run of the last 12 hours as a dispatch, without the ones `harness.rs` already shows
    /// (`ds_worker.py` started with `detach_run.py` leaves both a detach record and a receipt).
    pub fn dispatches(&mut self, now: i64, prompts: &[DetachPrompt], sessions: &HashMap<u32, String>) -> Vec<Dispatch> {
        self.find_covered(prompts);
        self.rows()
            .filter(|r| r.run.started_at > now - RECENT_MS || !r.run.state.is_terminal() || r.lane == Lane::Vertex)
            .filter(|r| !self.covered.contains_key(&r.run.id))
            .map(|r| {
                let owner = r.owner.as_ref().map(|o| match r.lane {
                    Lane::Vertex => sessions.values().find(|s| s.starts_with(o.as_str())).unwrap_or(o).clone(),
                    _ => o.clone(),
                });
                let count = match (r.run.swarm, r.run.total) {
                    (true, Some(n)) => format!("{} {n}갈래", r.run.title),
                    _ => r.run.title.clone(),
                };
                Dispatch {
                    id: r.run.id.clone(),
                    from_lead: owner.filter(|o| o.len() > 8),
                    origin_cwd: r.cwd.clone(),
                    lane: r.lane.clone(),
                    dest: r.dest.clone(),
                    model: Some(r.run.model.clone()).filter(|m| !m.is_empty()),
                    effort: r.effort.clone(),
                    task: Some(count),
                    state: r.run.state,
                    started_at: r.run.started_at,
                    ended_at: r.run.ended_at,
                    reason: r.run.reason.clone(),
                    rerouted_from: None,
                    tokens: r.run.tokens,
                    from_hint: None,
                }
            })
            .collect()
    }

    /// Pairs runs with the detach runs that started them: by prompt file, or by its hash while the run
    /// is live and has no receipt yet.
    fn find_covered(&mut self, prompts: &[DetachPrompt]) {
        let near = |r: &Row, at: i64| (at - r.run.started_at).abs() < 120_000;
        self.prompt_hashes.retain(|p, _| prompts.iter().any(|(q, _, _)| q == p));
        let mut fresh = Vec::new();
        for (p, at, _) in prompts {
            let wanted = !self.prompt_hashes.contains_key(p) && self.rows().any(|r| r.prompt_sha.is_some() && near(r, *at));
            if wanted && files::stamp(Path::new(p)).is_some_and(|s| s.len <= TASK_FILE_MAX) {
                fresh.extend(std::fs::read(p).ok().map(|b| (p.clone(), sha16(&b))));
            }
        }
        self.prompt_hashes.extend(fresh);
        // Nearest starts pair up first and a detach run stands for one run only, so one prompt sent
        // twice stays two pieces of work, and the same two on every round.
        let mut pairs: Vec<(i64, &String, &String)> = Vec::new();
        for r in self.rows() {
            for (p, at, id) in prompts {
                let by_hash = r.prompt_sha.is_some() && r.prompt_sha.as_ref() == self.prompt_hashes.get(p);
                if near(r, *at) && (by_hash || r.prompt_file.as_ref() == Some(p)) {
                    pairs.push(((at - r.run.started_at).abs(), &r.run.id, id));
                }
            }
        }
        pairs.sort();
        let mut covered: HashMap<String, String> = HashMap::new();
        let mut used = HashSet::new();
        for (_, run, id) in pairs {
            if !covered.contains_key(run) && used.insert(id) {
                covered.insert(run.clone(), id.clone());
            }
        }
        self.covered = covered;
    }

    /// The side panel: runs with something to show, and every lane's last 12 hours.
    /// `work` holds the dispatches of all lanes, these ones included.
    pub fn fleet<'a>(&mut self, now: i64, work: impl Iterator<Item = &'a Dispatch>) -> Fleet {
        let mut runs: Vec<FleetRun> = self
            .rows()
            .filter(|r| r.lane == Lane::DeepseekWorker)
            .map(|r| &r.run)
            .filter(|r| !r.state.is_terminal() || (now - r.ended_at.unwrap_or(r.started_at) <= SHOW_DONE_MS && (r.swarm || !r.tasks.is_empty())))
            .cloned()
            .map(|mut r| {
                // The screen finds a run's tasks by its dispatch.
                if let Some(id) = self.covered.get(&r.id) {
                    r.id.clone_from(id);
                }
                r
            })
            .collect();
        runs.sort_by(|a, b| a.state.is_terminal().cmp(&b.state.is_terminal()).then(b.started_at.cmp(&a.started_at)).then(a.id.cmp(&b.id)));
        runs.truncate(MAX_RUNS);
        let since = now.div_euclid(BUCKET_MS) * BUCKET_MS - (BUCKETS as i64 - 1) * BUCKET_MS;
        let mut next = Fleet { runs, lanes: lane_stats(work, since, now), since, bucket_ms: BUCKET_MS, rev: self.last.rev };
        if next != self.last {
            next.rev = self.last.rev.wrapping_add(1);
            self.last = next;
        }
        self.last.clone()
    }
}

/// Lanes in the fixed order the screen colours them. Subagents are left out: their records reach
/// back only as far as the sessions still open, so a 12-hour count of them would be wrong.
const LANE_ORDER: [(Lane, &str); 9] = [
    (Lane::DeepseekWorker, "deepseek_worker"),
    (Lane::ClaudeWorker, "claude_worker"),
    (Lane::CodexWorker, "codex_worker"),
    (Lane::Antigravity, "antigravity"),
    (Lane::WebGemini, "web_gemini"),
    (Lane::CosWebGpt, "cos_web_gpt"),
    (Lane::OpenaiApi, "openai_api"),
    (Lane::DotWorker, "dot_worker"),
    (Lane::Vertex, "vertex"),
];

pub fn lane_stats<'a>(work: impl Iterator<Item = &'a Dispatch>, since: i64, now: i64) -> Vec<LaneStat> {
    let mut seen = HashSet::new();
    let mut stats: Vec<(LaneStat, Vec<i64>)> = LANE_ORDER
        .iter()
        .map(|(_, name)| (LaneStat { lane: name, runs: 0, running: 0, failed: 0, p50_ms: None, tokens: None, buckets: vec![0; BUCKETS] }, Vec::new()))
        .collect();
    for d in work {
        let Some(i) = LANE_ORDER.iter().position(|(l, _)| *l == d.lane) else { continue };
        let running = d.state == DispatchState::Running;
        if (d.started_at < since && !running) || d.started_at > now + 60_000 || !seen.insert(&d.id) {
            continue;
        }
        let (s, times) = &mut stats[i];
        s.runs += 1;
        s.running += u32::from(running);
        s.failed += u32::from(d.state.is_terminal() && d.state != DispatchState::Done);
        if let Some(t) = d.tokens {
            *s.tokens.get_or_insert(0) += t;
        }
        // A Vertex line's two times are a reservation and its settlement, not a run.
        if let (DispatchState::Done, Some(end), true) = (d.state, d.ended_at, d.lane != Lane::Vertex) {
            times.push((end - d.started_at).max(0));
        }
        if d.started_at >= since {
            let slot = (((d.started_at - since) / BUCKET_MS) as usize).min(BUCKETS - 1);
            s.buckets[slot] = s.buckets[slot].saturating_add(1);
        }
    }
    stats
        .into_iter()
        .filter(|(s, _)| s.runs > 0)
        .map(|(mut s, mut times)| {
            times.sort_unstable();
            s.p50_ms = times.get(times.len() / 2).copied();
            s
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use crate::probe::{FakeProbe, Proc};
    use crate::time::now_ms;
    use crate::time::tests_support::iso;
    use serde_json::json;

    const RUN: &str = ".claude/ds-worker/receipts/running";

    fn reader(d: &TempDir) -> FleetReader {
        FleetReader::new(d.path(), &d.path().join(".ai-harness"))
    }

    fn whole_second(ms: i64) -> i64 {
        ms.div_euclid(1000) * 1000
    }

    fn running(pid: u32, started: i64, sub: &str, cwd: &str, sha: &str, extra: Value) -> String {
        let mut v = json!({"pid": pid, "started_kst": iso(started), "subcommand": sub, "mode": "write", "provider": "hive",
            "model": "flash", "max_turns": 40, "cwd": cwd, "prompt_sha256_16": sha, "last_action": null});
        for (k, x) in extra.as_object().unwrap() {
            v[k] = x.clone();
        }
        v.to_string()
    }

    fn alive(pid: u32, at: i64) -> FakeProbe {
        FakeProbe::default().with(pid, Proc::Alive { created_ms: at })
    }

    #[test]
    fn model_names() {
        assert_eq!(model_label("deepseek-ai/deepseek-v4.1-flash-1214"), "V4.1 Flash 1214");
        assert_eq!(model_label("deepseek-ai/DeepSeek-V4.1-Flash-1017"), "V4.1 Flash 1017");
        assert_eq!(model_label("zai-org/GLM-5.3-Flash:relay"), "GLM 5.3 Flash");
        assert_eq!(model_label("flash"), "V4.1 Flash");
        assert_eq!(model_label(""), "모델 미확인");
        let d = ds_destination("hive3", "deepseek-ai/deepseek-v4.1-flash-1214");
        assert_eq!((d.key.as_str(), d.label.as_str()), ("ds:hive", "DeepSeek · Hive"));
        assert_eq!(ds_destination("superlinked", "zai-org/GLM-5.3-Flash:relay").key, "ds:superlinked:glm");
        assert_eq!(ds_destination("", "").label, "DeepSeek · 자동 선택");
        assert_eq!(ds_destination("river3", "mistral-large").label, "Mistral · River");
    }

    #[test]
    fn tool_calls_in_words() {
        let step = |v: Value| step_of(&v).map(|s| s.label);
        let at = "2026-12-23T22:05:11+09:00";
        assert_eq!(step(json!({"tool": "parallel_readonly", "tools": ["read_file", "read_file"], "batch_size": 2, "at_kst": at})).as_deref(), Some("파일 2개 함께 읽기"));
        assert_eq!(step(json!({"tool": "parallel_readonly", "tools": ["read_file", "list_files"], "batch_size": 2, "at_kst": at})).as_deref(), Some("읽기 2건 함께"));
        assert_eq!(step(json!({"tool": "grep_text", "path": "a/b.rs", "at_kst": at})).as_deref(), Some("b.rs에서 찾기"));
        assert_eq!(step(json!({"tool": "run_bash", "programs": ["cd", "rg", "?"], "at_kst": at})).as_deref(), Some("rg 실행"));
        assert_eq!(step(json!({"tool": "read_file", "at_kst": "no time"})), None);
    }

    #[test]
    fn task_labels_skip_the_shared_opening() {
        let body = "{\"id\":\"a\",\"prompt\":\"# 공통 지시\\n[목표] 숫자 읽기\"}\n{\"id\":\"b\",\"prompt\":\"# 공통 지시\\n[목표] 표 읽기\"}\n";
        let l = parse_task_list(body.as_bytes()).unwrap();
        assert_eq!(l.iter().map(|t| (t.id.as_str(), t.label.as_deref().unwrap())).collect::<Vec<_>>(), [("a", "[목표] 숫자 읽기"), ("b", "[목표] 표 읽기")]);
        let same = "{\"id\":\"a\",\"prompt\":\"같은 글\"}\n{\"id\":\"b\",\"prompt\":\"같은 글\"}";
        assert_eq!(parse_task_list(same.as_bytes()).unwrap()[1].label, None, "the id tells them apart, the text does not");
        let opening = "You review C# code of a small deterministic simulation for ";
        let cut = format!("{{\"id\":\"a\",\"prompt\":\"{opening}races\\n파일 A\"}}\n{{\"id\":\"b\",\"prompt\":\"{opening}leaks\\n파일 B\"}}");
        assert_eq!(parse_task_list(cut.as_bytes()).unwrap()[1].label.as_deref(), Some("파일 B"), "a difference past the cut cannot be seen");
        let array = parse_task_list("[{\"id\":\"a\",\"prompt\":\"글\",\"max_turns\":7}]".as_bytes()).unwrap();
        assert_eq!((array.len(), array[0].max_turns), (1, Some(7)));
        assert!(parse_task_list(b"{\"id\":\"a\"}").is_none(), "a result file is not a task list");
    }

    #[test]
    fn swarm_from_start_to_finish() {
        let d = TempDir::new("fleet-swarm");
        let now = whole_second(now_ms());
        let started = now - 20_000;
        let work = d.path().join("work");
        let tasks = "{\"id\":\"t1\",\"prompt\":\"읽기\"}\n{\"id\":\"t2\",\"prompt\":\"쓰기\"}\n{\"id\":\"t3\",\"prompt\":\"시험\"}\n";
        d.write("work/tasks.jsonl", tasks);
        let out = work.join("out.jsonl");
        let act = |tool: &str, at: i64, extra: &str| json!({"tool": tool, "at_kst": iso(at), "turn": 3, "path": extra, "programs": [extra]});
        let by = json!({"by_task": {"t1": act("read_file", now - 9_000, "src/a.rs")}});
        d.write(&format!("{RUN}/77.json"), &running(77, started, "swarm", &work.to_string_lossy(), &sha16(tasks.as_bytes()), by));
        d.write(".claude/ds-worker/locks/outlock-x.lock", &json!({"pid": 77, "started": iso(started), "out_file": out.to_string_lossy()}).to_string());
        let mut r = reader(&d);
        let probe = alive(77, started);
        r.scan(now, &probe, &HashMap::new());
        let seen = r.dispatches(now, &[], &HashMap::new());
        let f = r.fleet(now, seen.iter());
        let run = &f.runs[0];
        assert_eq!((run.state, run.total, run.done), (DispatchState::Running, Some(3), 0));
        assert_eq!(run.tasks[0].state, TaskState::Running);
        assert_eq!(run.tasks[0].steps[0].label, "a.rs 읽기");
        assert_eq!(run.tasks[1].state, TaskState::Waiting, "nothing recorded about it yet");

        let by = json!({"by_task": {"t1": act("run_bash", now - 5_000, "cargo"), "t2": act("write_file", now - 4_000, "b.rs")}, "x": 1});
        d.write(&format!("{RUN}/77.json"), &running(77, started, "swarm", &work.to_string_lossy(), &sha16(tasks.as_bytes()), by));
        let row = |id: &str, ok: bool| format!("{{\"id\":\"{id}\",\"status\":\"{}\",\"code\":\"{}\",\"provider\":\"hive1\",\"model\":\"deepseek-ai/deepseek-v4.1-flash-1214\",\"elapsed_ms\":1200.5,\"output_tokens\":50,\"result\":\"x\"}}\n", if ok { "ok" } else { "error" }, if ok { "OK" } else { "F-TIMEOUT" });
        d.write("work/out.jsonl", &row("t1", true));
        r.scan(now + 1_000, &probe, &HashMap::new());
        let seen = r.dispatches(now, &[], &HashMap::new());
        let f2 = r.fleet(now + 1_000, seen.iter());
        assert!(f2.rev > f.rev);
        let run = &f2.runs[0];
        assert_eq!((run.done, run.model.as_str(), run.tokens), (1, "V4.1 Flash 1214", Some(50)));
        assert_eq!(run.tasks[0].steps.iter().map(|s| s.label.as_str()).collect::<Vec<_>>(), ["a.rs 읽기", "cargo 실행"]);
        assert_eq!(run.tasks[1].state, TaskState::Running);

        d.append("work/out.jsonl", &(row("t2", true) + &row("t3", false)));
        std::fs::remove_file(d.path().join(RUN).join("77.json")).unwrap();
        r.scan(now + 2_000, &FakeProbe::default(), &HashMap::new());
        let done = r.dispatches(now + 2_000, &[], &HashMap::new());
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].id, format!("ds-fast/77-{started}"), "the same run, now finished");
        assert_eq!((done[0].state, done[0].reason.as_deref()), (DispatchState::Failed, Some("3건 중 1건 못 끝냄")));
        let f3 = r.fleet(now + 2_000, done.iter());
        assert_eq!(f3.runs[0].tasks[2].reason.as_deref(), Some("시간 초과"));
        assert_eq!((f3.lanes[0].lane, f3.lanes[0].runs, f3.lanes[0].failed), ("deepseek_worker", 1, 1));
        assert_eq!(r.fleet(now + 2_000, done.iter()).rev, f3.rev, "nothing changed");
    }

    #[test]
    fn single_run_keeps_its_id_steps_and_session_when_the_receipt_arrives() {
        let d = TempDir::new("fleet-agent");
        let now = whole_second(now_ms());
        let started = now - 30_000;
        let extra = json!({"last_action": {"tool": "edit_file", "path": "x/y.rs", "at_kst": iso(now - 2_000), "turn": 5}});
        d.write(&format!("{RUN}/9.json"), &running(9, started, "agent", "C:\\w\\proj", "", extra));
        let mut r = reader(&d);
        let mut probe = alive(9, started);
        probe.parents.insert(9, 5);
        r.scan(now, &probe, &HashMap::from([(5, "session-abc-123".to_string())]));
        let live = r.dispatches(now, &[], &HashMap::new());
        assert_eq!(live[0].from_lead.as_deref(), Some("session-abc-123"));
        assert_eq!(live[0].task.as_deref(), Some("proj · 작업"));
        std::fs::remove_file(d.path().join(RUN).join("9.json")).unwrap();
        let receipt = json!({"schema": "ds_fast.receipt/1", "invocation_id": "inv1", "code": "OK", "provider": "hive1", "cwd": "C:/w/proj",
            "model": "deepseek-ai/deepseek-v4.1-flash-1214", "started_kst": iso(started + 1_000), "ended_kst": iso(now), "mode": "write",
            "usage": {"output_tokens": 900}, "prompt_source": "file:C:/w/prompt.md"});
        d.write(&format!(".claude/ds-worker/receipts/{}/inv1.json", day_folder(now)), &receipt.to_string());
        r.scan(now + 1_000, &FakeProbe::default(), &HashMap::new());
        let done = r.dispatches(now + 1_000, &[], &HashMap::new());
        assert_eq!(done.len(), 1, "the live row and its receipt are one run");
        assert_eq!((done[0].id.as_str(), done[0].state), (live[0].id.as_str(), DispatchState::Done));
        assert_eq!(done[0].from_lead.as_deref(), Some("session-abc-123"));
        let f = r.fleet(now + 1_000, done.iter());
        assert_eq!((f.runs[0].tasks[0].state, f.runs[0].tasks[0].steps[0].label.as_str()), (TaskState::Done, "y.rs 고치기"));
        // The same run seen by harness.rs through its detach record is not counted twice.
        assert!(r.dispatches(now, &[(norm_path("C:/w/prompt.md"), started, "ds-worker/x".into())], &HashMap::new()).is_empty());
    }

    #[test]
    fn a_receipt_written_before_the_record_goes_away_is_still_one_run() {
        let d = TempDir::new("fleet-early");
        let now = whole_second(now_ms());
        let started = now - 30_000;
        d.write(&format!("{RUN}/9.json"), &running(9, started, "agent", "C:\\w\\proj", "", json!({})));
        let receipt = json!({"invocation_id": "inv1", "code": "OK", "provider": "hive1", "cwd": "C:/w/proj", "model": "flash", "started_kst": iso(started), "ended_kst": iso(now)});
        d.write(&format!(".claude/ds-worker/receipts/{}/inv1.json", day_folder(now)), &receipt.to_string());
        let mut r = reader(&d);
        r.scan(now, &alive(9, started), &HashMap::new());
        let one = r.dispatches(now, &[], &HashMap::new());
        assert_eq!((one.len(), one[0].state), (1, DispatchState::Running));
        // The record could not be deleted: its own mark says the run ended normally.
        d.write(&format!("{RUN}/9.done"), "{}");
        r.scan(now + 1_000, &FakeProbe::default(), &HashMap::new());
        let one = r.dispatches(now + 1_000, &[], &HashMap::new());
        assert_eq!((one.len(), one[0].state), (1, DispatchState::Done));
    }

    #[test]
    fn two_runs_of_one_folder_in_one_second_keep_their_own_receipts() {
        let d = TempDir::new("fleet-twins");
        let now = whole_second(now_ms());
        let started = now - 30_000;
        let mut names = Vec::new();
        for (pid, body) in [(21u32, "첫 지시"), (22, "둘째 지시")] {
            let file = d.write(&format!("p{pid}.md"), body);
            let act = json!({"last_action": {"tool": "read_file", "path": format!("f{pid}.rs"), "at_kst": iso(now - 5_000), "turn": 1}});
            d.write(&format!("{RUN}/{pid}.json"), &running(pid, started, "agent", "C:\\w\\proj", &sha16(body.as_bytes()), act));
            names.push(file.to_string_lossy().into_owned());
        }
        let mut r = reader(&d);
        let probe = alive(21, started).with(22, Proc::Alive { created_ms: started });
        r.scan(now, &probe, &HashMap::new());
        for (i, pid) in [(1usize, 22u32), (0, 21)] {
            let receipt = json!({"invocation_id": format!("inv{pid}"), "code": "OK", "provider": "hive1", "cwd": "C:/w/proj", "model": "flash",
                "started_kst": iso(started), "ended_kst": iso(now), "prompt_source": format!("file:{}", names[i])});
            d.write(&format!(".claude/ds-worker/receipts/{}/inv{pid}.json", day_folder(now)), &receipt.to_string());
            std::fs::remove_file(d.path().join(RUN).join(format!("{pid}.json"))).unwrap();
        }
        r.scan(now + 1_000, &FakeProbe::default(), &HashMap::new());
        let all = r.dispatches(now + 1_000, &[], &HashMap::new());
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|x| x.state == DispatchState::Done));
        for row in r.receipts.values().flatten() {
            let pid = row.run.id.trim_start_matches("ds-fast/").split('-').next().unwrap();
            assert!(row.prompt_file.as_ref().unwrap().ends_with(&format!("p{pid}.md")), "{} got {:?}", row.run.id, row.prompt_file);
            assert_eq!(row.run.tasks[0].steps[0].label, format!("f{pid}.rs 읽기"));
        }
    }

    #[test]
    fn resumed_swarm_counts_its_own_tokens_and_korean_task_ids_find_their_steps() {
        let d = TempDir::new("fleet-resume");
        let now = whole_second(now_ms());
        let started = now - 5_000;
        let tasks = "{\"id\":\"작업 1\",\"prompt\":\"가\"}\n{\"id\":\"b\",\"prompt\":\"나\"}\n";
        d.write("w/tasks.txt", tasks);
        let row = |id: &str, tokens: u32| json!({"id": id, "status": "ok", "code": "OK", "elapsed_ms": 10, "output_tokens": tokens}).to_string() + "\n";
        let out = d.write("w/out.jsonl", &row("b", 900));
        let old = std::fs::File::options().write(true).open(&out).unwrap();
        old.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(600)).unwrap();
        drop(old);
        let by = json!({"by_task": {"1": {"tool": "read_file", "path": "k.rs", "at_kst": iso(now - 1_000), "turn": 2}}});
        d.write(&format!("{RUN}/5.json"), &running(5, started, "swarm", "", &sha16(tasks.as_bytes()), by));
        d.write(".claude/ds-worker/locks/outlock-y.lock", &json!({"pid": 5, "started": iso(started), "out_file": out.to_string_lossy()}).to_string());
        let mut r = reader(&d);
        r.scan(now, &alive(5, started), &HashMap::new());
        d.append("w/out.jsonl", &(row("작업 1", 40) + &row("남의 줄", 5_000)));
        r.scan(now + 1_000, &alive(5, started), &HashMap::new());
        let f = r.fleet(now + 1_000, std::iter::empty());
        let run = &f.runs[0];
        assert_eq!((run.total, run.done, run.tokens), (Some(2), 2, Some(40)));
        assert_eq!(run.tasks[0].steps[0].label, "k.rs 읽기");
    }

    #[test]
    fn a_record_without_its_process_is_lost_not_running() {
        let d = TempDir::new("fleet-dead");
        let now = whole_second(now_ms());
        d.write(&format!("{RUN}/8.json"), &running(8, now - 60_000, "swarm", "", "", json!({"proc_created_100ns": "134424904050297892"})));
        let mut r = reader(&d);
        // The pid lives again as another program.
        r.scan(now, &alive(8, now - 1_000), &HashMap::new());
        assert_eq!(r.dispatches(now, &[], &HashMap::new())[0].state, DispatchState::Lost);
        std::fs::remove_file(d.path().join(RUN).join("8.json")).unwrap();
        r.scan(now + 1_000, &FakeProbe::default(), &HashMap::new());
        assert_eq!(r.dispatches(now, &[], &HashMap::new())[0].state, DispatchState::Lost, "moved to crashed/ later");
    }

    #[test]
    fn half_written_records_and_missing_folders_change_nothing() {
        let d = TempDir::new("fleet-torn");
        let now = whole_second(now_ms());
        let mut r = reader(&d);
        r.scan(now, &FakeProbe::default(), &HashMap::new());
        assert!(r.dispatches(now, &[], &HashMap::new()).is_empty());
        let p = format!("{RUN}/7.json");
        d.write(&p, &running(7, now - 5_000, "agent", "C:\\w\\a", "", json!({})));
        r.scan(now, &alive(7, now - 5_000), &HashMap::new());
        d.write(&p, "{\"pid\": 7, \"sta");
        r.scan(now + 1_000, &alive(7, now - 5_000), &HashMap::new());
        assert_eq!(r.dispatches(now, &[], &HashMap::new())[0].state, DispatchState::Running);
    }

    #[test]
    fn a_damaged_record_does_not_keep_a_dead_run_alive() {
        let d = TempDir::new("fleet-torn-dead");
        let now = whole_second(now_ms());
        let p = format!("{RUN}/7.json");
        d.write(&p, &running(7, now - 5_000, "agent", "C:\\w\\a", "", json!({})));
        let mut r = reader(&d);
        r.scan(now, &alive(7, now - 5_000), &HashMap::new());
        d.write(&p, "{\"pid\": 7, \"sta");
        r.scan(now + 1_000, &FakeProbe::default(), &HashMap::new());
        assert_eq!(r.dispatches(now, &[], &HashMap::new())[0].state, DispatchState::Lost);
    }

    #[test]
    fn a_receipt_beats_a_record_its_process_left_behind() {
        let d = TempDir::new("fleet-leftover");
        let now = whole_second(now_ms());
        let started = now - 30_000;
        let p = format!("{RUN}/9.json");
        d.write(&p, &running(9, started, "agent", "C:\\w\\proj", "", json!({})));
        let mut r = reader(&d);
        r.scan(now, &alive(9, started), &HashMap::new());
        let receipt = json!({"invocation_id": "inv1", "code": "OK", "provider": "hive1", "cwd": "C:/w/proj", "model": "flash", "started_kst": iso(started), "ended_kst": iso(now)});
        d.write(&format!(".claude/ds-worker/receipts/{}/inv1.json", day_folder(now)), &receipt.to_string());
        for t in [1_000, 2_000] {
            r.scan(now + t, &FakeProbe::default(), &HashMap::new());
            let one = r.dispatches(now + t, &[], &HashMap::new());
            assert_eq!((one.len(), one[0].state), (1, DispatchState::Done));
        }
        std::fs::remove_file(d.path().join(&p)).unwrap();
        r.scan(now + 3_000, &FakeProbe::default(), &HashMap::new());
        let one = r.dispatches(now + 3_000, &[], &HashMap::new());
        assert_eq!((one.len(), one[0].state), (1, DispatchState::Done), "and it stays one run");
    }

    #[test]
    fn a_dead_run_does_not_take_the_session_that_reused_its_pid() {
        let d = TempDir::new("fleet-reused");
        let now = whole_second(now_ms());
        d.write(&format!("{RUN}/8.json"), &running(8, now - 60_000, "agent", "C:\\w\\a", "", json!({"proc_created_100ns": "134424904050297892"})));
        let mut probe = alive(8, now - 1_000);
        probe.parents.insert(8, 5);
        let mut r = reader(&d);
        r.scan(now, &probe, &HashMap::from([(5, "session-abc-123".to_string())]));
        let one = r.dispatches(now, &[], &HashMap::new());
        assert_eq!((one[0].state, one[0].from_lead.as_deref()), (DispatchState::Lost, None));
    }

    #[test]
    fn a_run_started_within_this_second_is_not_lost() {
        let d = TempDir::new("fleet-newborn");
        let now = whole_second(now_ms());
        d.write(&format!("{RUN}/6.json"), &running(6, now, "agent", "C:\\w\\a", "", json!({})));
        let mut r = reader(&d);
        r.scan(now + 400, &FakeProbe::default(), &HashMap::new());
        assert_eq!(r.dispatches(now + 400, &[], &HashMap::new())[0].state, DispatchState::Running);
        r.scan(now + 1_400, &FakeProbe::default(), &HashMap::new());
        assert_eq!(r.dispatches(now + 1_400, &[], &HashMap::new())[0].state, DispatchState::Lost);
    }

    #[test]
    fn a_detach_run_and_its_live_swarm_are_one_piece_of_work() {
        let d = TempDir::new("fleet-detach");
        let now = whole_second(now_ms());
        let started = now - 20_000;
        let tasks = "{\"id\":\"a\",\"prompt\":\"가\"}\n{\"id\":\"b\",\"prompt\":\"나\"}\n";
        let file = d.write("w/tasks.jsonl", tasks);
        let by = json!({"by_task": {"a": {"tool": "read_file", "path": "k.rs", "at_kst": iso(now - 1_000), "turn": 2}}});
        let cwd = d.path().join("w");
        for pid in [5u32, 6] {
            d.write(&format!("{RUN}/{pid}.json"), &running(pid, started, "swarm", &cwd.to_string_lossy(), &sha16(tasks.as_bytes()), by.clone()));
        }
        let mut r = reader(&d);
        r.scan(now, &alive(5, started).with(6, Proc::Alive { created_ms: started }), &HashMap::new());
        let prompts = [(norm_path(&file.to_string_lossy()), started - 1_000, "ds-worker/x".to_string())];
        let work = r.dispatches(now, &prompts, &HashMap::new());
        assert_eq!(work.len(), 1, "one detach run stands for one swarm, not for both");
        let f = r.fleet(now, work.iter());
        let own = f.runs.iter().find(|x| x.id == "ds-worker/x").expect("the swarm answers to its detach run");
        assert_eq!(own.tasks[0].steps[0].label, "k.rs 읽기");
    }

    #[test]
    fn a_swarm_without_its_task_list_counts_each_task_once() {
        let d = TempDir::new("fleet-nolist");
        let now = whole_second(now_ms());
        let started = now - 20_000;
        let act = |at: i64| json!({"tool": "read_file", "path": "k.rs", "at_kst": iso(at), "turn": 2});
        let row = |id: &str| json!({"id": id, "status": "ok", "code": "OK", "elapsed_ms": 10, "output_tokens": 5}).to_string() + "\n";
        let out = d.write("w/out.jsonl", &row("step:1"));
        let by = json!({"by_task": {"step1": act(now - 3_000), "step2": act(now - 2_000)}});
        d.write(&format!("{RUN}/5.json"), &running(5, started, "swarm", "", "", by));
        d.write(".claude/ds-worker/locks/outlock-z.lock", &json!({"pid": 5, "started": iso(started), "out_file": out.to_string_lossy()}).to_string());
        let mut r = reader(&d);
        r.scan(now, &alive(5, started), &HashMap::new());
        let f = r.fleet(now, std::iter::empty());
        let states: Vec<_> = f.runs[0].tasks.iter().map(|t| (t.id.as_str(), t.state)).collect();
        assert_eq!(states, [("step2", TaskState::Running), ("step:1", TaskState::Done)]);
        std::fs::remove_file(d.path().join(RUN).join("5.json")).unwrap();
        r.scan(now + 1_000, &FakeProbe::default(), &HashMap::new());
        let end = r.dispatches(now + 1_000, &[], &HashMap::new());
        assert_eq!((end[0].state, end[0].reason.as_deref()), (DispatchState::Failed, Some("2건 중 1건 못 끝냄")));
    }

    #[test]
    fn a_half_written_dot_session_is_not_an_answer() {
        let d = TempDir::new("fleet-dot");
        let now = now_ms();
        let job = ".ai-harness/state/dot-worker/job-a1";
        d.write(&format!("{job}/submitted.json"), &json!({"submitted_ms": now - 5_000}).to_string());
        d.write(&format!("{job}/session.json"), "{\"ok\": tr");
        let mut r = reader(&d);
        r.scan(now, &FakeProbe::default(), &HashMap::new());
        assert_eq!(r.dispatches(now, &[], &HashMap::new())[0].state, DispatchState::Running);
        d.write(&format!("{job}/reply.json"), "{}");
        r.scan(now + 3_000, &FakeProbe::default(), &HashMap::new());
        assert_eq!(r.dispatches(now, &[], &HashMap::new())[0].state, DispatchState::Done);
    }

    #[test]
    fn one_damaged_receipt_does_not_reopen_the_folder_every_round() {
        let d = TempDir::new("fleet-badreceipt");
        let now = now_ms();
        let day = format!(".claude/ds-worker/receipts/{}", day_folder(now));
        let bad = d.write(&format!("{day}/bad.json"), "{\"invoc");
        let mut r = reader(&d);
        r.scan(now, &FakeProbe::default(), &HashMap::new());
        assert!(r.receipt_dirs.is_empty(), "it may still be being written");
        let file = std::fs::File::options().write(true).open(&bad).unwrap();
        file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(120)).unwrap();
        drop(file);
        r.scan(now + 1_000, &FakeProbe::default(), &HashMap::new());
        assert_eq!(r.receipt_dirs.len(), 1);
    }

    #[test]
    fn openai_api_calls_run_then_settle() {
        let d = TempDir::new("fleet-api");
        let now = now_ms();
        let id = format!("ask_{}_42", now - 4_000);
        d.write(&format!(".ai-harness/state/oai-sol/inflight/{id}.json"), &json!({"id": id, "ts_ms": now - 4_000, "project": "oaw"}).to_string());
        let mut r = reader(&d);
        r.scan(now, &alive(42, now - 5_000), &HashMap::new());
        assert_eq!(r.dispatches(now, &[], &HashMap::new())[0].state, DispatchState::Running);
        std::fs::remove_file(d.path().join(format!(".ai-harness/state/oai-sol/inflight/{id}.json"))).unwrap();
        let line = |id: &str, kind: &str, exit: i64| json!({"id": id, "kind": kind, "ts_ms": now, "elapsed_ms": 4000, "model": "gpt-6.3-astra", "exit_code": exit, "state": "F-TIMEOUT", "project": "oaw", "output_tokens": 7}).to_string() + "\n";
        d.write(".ai-harness/state/oai-sol/ledger.jsonl", &(line(&id, "ask", 0) + &line("ask_1_1", "ask", 4) + &line("c", "canary", 0)));
        r.scan(now + 1_000, &FakeProbe::default(), &HashMap::new());
        let mut all = r.dispatches(now + 1_000, &[], &HashMap::new());
        all.sort_by_key(|x| x.reason.clone());
        assert_eq!(all.len(), 2, "canary calls are not work");
        assert_eq!((all[0].state, all[0].dest.label.as_str()), (DispatchState::Done, "GPT-6.3 Astra · API"));
        assert_eq!(all[1].reason.as_deref(), Some("시간 초과"));
    }

    #[test]
    fn vertex_ledger_lines() {
        let now = parse_iso_ms("2026-12-23T20:00:00+09:00").unwrap();
        let body = "| 설명 줄 |\n2026-12-23 16:23 | 예약 | a-1 | ₩3,000 | 어느 해커톤 Claude cc9c254d · gemini-3.8-flash HIGH 1건\n\n2026-12-23 16:25 | 정산 | a-1 | ₩431 | gemini-3.8-flash HTTP 200\n2026-12-23 19:46 | 예약 | b-1 | ₩3,000 | AICD 조사 · gemini-helium (Claude eea78d96)\n2026-12-23 12:00 | 예약 | old | ₩1 | 잊힌 예약\n2026-12-23 19:00 | 대조 | - | 잔액\n";
        let mut rows = parse_vertex(body, now);
        rows.sort_by_key(|r| r.run.started_at);
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0].run.state, rows[0].dest.label.as_str(), rows[0].owner.as_deref()), (DispatchState::Done, "Gemini 3.8 Flash · Vertex", Some("cc9c254d")));
        assert_eq!((rows[1].run.state, rows[1].run.title.as_str()), (DispatchState::Queued, "AICD 조사"));
    }

    #[test]
    fn lane_stats_count_each_run_once_and_bucket_by_start() {
        let now = 1_800_000_000_000;
        let since = now - RECENT_MS;
        let one = |id: &str, lane: Lane, ago: i64, took: Option<i64>, state: DispatchState| Dispatch {
            id: id.into(),
            from_lead: None,
            origin_cwd: None,
            dest: Destination { key: "k".into(), label: "l".into(), lane: lane.clone(), vendor: None, provider: None },
            lane,
            model: None,
            effort: None,
            task: None,
            state,
            started_at: now - ago,
            ended_at: took.map(|t| now - ago + t),
            reason: None,
            rerouted_from: None,
            tokens: Some(10),
            from_hint: None,
        };
        let work = [
            one("a", Lane::DeepseekWorker, 60_000, Some(9_000), DispatchState::Done),
            one("a", Lane::DeepseekWorker, 60_000, Some(9_000), DispatchState::Done),
            one("b", Lane::DeepseekWorker, RECENT_MS - 1, Some(3_000), DispatchState::Failed),
            one("c", Lane::DeepseekWorker, RECENT_MS + 5_000, None, DispatchState::Running),
            one("d", Lane::DeepseekWorker, RECENT_MS + 5_000, Some(1), DispatchState::Done),
            one("e", Lane::Subagent, 1_000, None, DispatchState::Running),
        ];
        let s = lane_stats(work.iter(), since, now);
        assert_eq!(s.len(), 1);
        assert_eq!((s[0].runs, s[0].running, s[0].failed, s[0].p50_ms, s[0].tokens), (3, 1, 1, Some(9_000), Some(30)));
        assert_eq!((s[0].buckets[0], s[0].buckets[BUCKETS - 1]), (1, 1));
        assert_eq!(s[0].buckets.iter().sum::<u16>(), 2, "a run started before the window has no bucket");
    }
}
