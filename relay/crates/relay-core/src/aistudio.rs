//! AI Studio (AIS) playground use: `aistudio_web.mjs` asks the web AI Studio playground.
//!
//! - `work/aistudio-web-jobs/<id>/job.json` is one ask. `<id>` is `YYYYMMDDHHMMSS-xxxxxx` (UTC).
//!   `outcome` and `finishedAt` appear only when the ask ends; a file can be half written.
//! - `state/gemini-web/active/<id>.json` registers an ask that is running now (shared with web
//!   Gemini). An `outcome` in job.json wins over a leftover active file.
//!
//! The playground limit is per model per day, and nothing tells how much is left or when it
//! resets. So this reports only what is known: how many asks went out in the last 24 hours, how
//! many Google refused, and how the last one ended. No percentage, no reset time.

use crate::files::{self, JsonRead, Stamp};
use crate::state::ChannelEvent;
use crate::text::short;
use crate::time::parse_iso_ms;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// Asks counted in a model's row: started within this window.
pub const WINDOW_MS: i64 = 24 * 3_600_000;
/// Job folders older than this are not looked at.
pub const RECENT_MS: i64 = 8 * 24 * 3_600_000;
/// At most this many job folders (newest first) are read per scan (raised for busy 24h windows, VSM #29).
pub const MAX_JOBS: usize = 1000;
const DIR_SWEEP_MS: i64 = 30_000;
const FUTURE_SLACK_MS: i64 = 60_000;

/// How an ask ended, as far as the playground limit is concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sent {
    /// The request left the page: it counts against the limit.
    Sent,
    /// Google answered with a refusal (limit, busy model, no permission).
    Refused,
    /// Nothing left the page.
    NotSent,
}

/// Outcome strings are `aistudio_web.mjs`'s own. `page_translated` is written in two places:
/// at setup (before anything is sent) and after an answer came back translated; `phase` tells them apart.
pub fn classify_outcome(outcome: &str, phase: Option<&str>) -> Sent {
    match outcome {
        "page_translated" if matches!(phase, Some("start") | Some("setup")) => Sent::NotSent,
        "answered" | "page_translated" | "stalled" | "timeout" | "empty_answer" | "model_error" | "send_ambiguous" => Sent::Sent,
        "quota_exhausted" | "model_busy" | "permission_denied" => Sent::Refused,
        _ => Sent::NotSent,
    }
}

/// One ask as read from its job.json.
#[derive(Debug, Clone, PartialEq)]
pub struct AisJob {
    pub id: String,
    /// `model.readback`, else `requested.model`; None when the file names neither.
    pub model: Option<String>,
    pub started_ms: i64,
    pub finished_ms: Option<i64>,
    pub source_id: Option<String>,
    pub match_path: Option<String>,
    pub input_path: Option<String>,
    pub outcome: Option<String>,
    pub phase: Option<String>,
}

/// `20261123133359-860072` → epoch ms of 2026-11-23 13:33:59 UTC.
pub fn id_time_ms(id: &str) -> Option<i64> {
    let digits = id.get(..14)?;
    if !digits.bytes().all(|c| c.is_ascii_digit()) || id.as_bytes().get(14).is_some_and(|c| *c != b'-') {
        return None;
    }
    let iso = format!("{}-{}-{}T{}:{}:{}Z", &digits[..4], &digits[4..6], &digits[6..8], &digits[8..10], &digits[10..12], &digits[12..14]);
    parse_iso_ms(&iso)
}

pub fn parse_job(v: &Value, dir_name: &str) -> Option<AisJob> {
    if !v.is_object() {
        return None;
    }
    let text = |x: &Value| x.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let id = text(&v["id"]).unwrap_or_else(|| dir_name.to_string());
    let started_ms = v["startedAt"].as_str().and_then(parse_iso_ms).or_else(|| id_time_ms(&id))?;
    let finished_ms = v["finishedAt"].as_str().and_then(parse_iso_ms);
    let path = v["answer"]["out"].as_str();
    let brain = crate::harness::extract_agy_brain_session;
    let input = v["question"]["file"].as_str();
    let question_owner = input.and_then(brain);
    let output_owner = path.and_then(brain);
    let conflict = matches!((&question_owner, &output_owner), (Some(a), Some(b)) if a != b);
    let source_id = if conflict { None } else { question_owner.or(output_owner) };
    let absolute = |p: &&str| !conflict && Path::new(p).is_absolute();
    let input_path = input.filter(absolute).map(|p| format!("ais-in:{}", crate::text::norm_path(p)));
    let match_path = path.filter(absolute).map(|p| format!("ais-out:{}", crate::text::norm_path(p)));
    Some(AisJob { source_id, match_path, input_path, finished_ms, model: text(&v["model"]["readback"]).or_else(|| text(&v["requested"]["model"])), started_ms, outcome: text(&v["outcome"]), phase: text(&v["phase"]), id })
}

/// Short name: `gemini-4-argon` → "Argon". Anything else is kept, cut to 14 characters.
pub fn model_label(model: &str) -> String {
    let parts: Vec<&str> = model.trim().split('-').collect();
    if let [g, ver, name] = parts.as_slice() {
        let is_version = !ver.is_empty() && ver.chars().all(|c| c.is_ascii_digit() || c == '.');
        if g.eq_ignore_ascii_case("gemini") && is_version && !name.is_empty() && name.chars().all(|c| c.is_ascii_alphabetic()) {
            let mut c = name.chars();
            if let Some(f) = c.next() {
                return f.to_ascii_uppercase().to_string() + &c.as_str().to_ascii_lowercase();
            }
        }
    }
    short(model, 14)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AisState {
    /// A job of this model is running now.
    Running,
    /// The last finished job was answered.
    Ok,
    /// A quota_exhausted within 24 hours, with no answered after it.
    Exhausted,
    /// The last finished job was model_busy.
    Busy,
    /// Anything else (sent without an answer, refused for permission, not sent).
    Failed,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct AisModel {
    pub model: String,
    pub label: String,
    pub sent_24h: u32,
    pub refused_24h: u32,
    pub state: AisState,
    /// The outcome of the model's last finished job, as written.
    pub last_outcome: Option<String>,
    /// Start of the model's last attempt.
    pub last_at: i64,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct AisUsage {
    /// Models attempted in the last 24 hours, latest attempt first.
    pub models: Vec<AisModel>,
    /// AIS jobs running now.
    pub running: u32,
    /// Start of the last attempt of any model.
    pub last_at: Option<i64>,
}

/// A job runs when it has no outcome and its active file is there.
fn is_running(j: &AisJob, active: &HashSet<String>) -> bool {
    j.outcome.is_none() && j.finished_ms.is_none() && active.contains(&j.id)
}

fn activity_state(job: &AisJob, active: &HashSet<String>) -> &'static str {
    if is_running(job, active) {
        return "running";
    }
    match job.outcome.as_deref() {
        Some("answered") => "done",
        Some("quota_exhausted") => "quota_stopped",
        Some("permission_denied") => "denied",
        Some("model_busy" | "busy") => "busy",
        Some("truncated") => "truncated",
        Some("timeout") => "timeout",
        None | Some("send_ambiguous" | "stalled") => "unknown",
        Some(_) => "failed",
    }
}

/// One model's row from its jobs in the window. `jobs` must be in start order (oldest first).
fn model_row(model: &str, jobs: &[&AisJob], active: &HashSet<String>) -> Option<AisModel> {
    let last = jobs.last()?;
    let mut sent = 0u32;
    let mut refused = 0u32;
    for j in jobs {
        match j.outcome.as_deref().map(|o| classify_outcome(o, j.phase.as_deref())) {
            Some(Sent::Sent) => sent += 1,
            Some(Sent::Refused) => refused += 1,
            Some(Sent::NotSent) | None => {}
        }
    }
    let finished: Vec<&AisJob> = jobs.iter().copied().filter(|j| j.outcome.is_some()).collect();
    let last_outcome = finished.last().and_then(|j| j.outcome.clone());
    let exhausted = finished.iter().rposition(|j| j.outcome.as_deref() == Some("quota_exhausted")).is_some_and(|i| !finished[i + 1..].iter().any(|j| j.outcome.as_deref() == Some("answered")));
    let state = if jobs.iter().any(|j| is_running(j, active)) {
        AisState::Running
    } else {
        match last_outcome.as_deref() {
            Some("answered") => AisState::Ok,
            _ if exhausted => AisState::Exhausted,
            Some("model_busy") => AisState::Busy,
            _ => AisState::Failed,
        }
    };
    Some(AisModel { model: model.to_string(), label: model_label(model), sent_24h: sent, refused_24h: refused, state, last_outcome, last_at: last.started_ms })
}

/// The whole picture from parsed jobs (any order) and the ids that have an active file.
pub fn summarize(jobs: &[AisJob], active: &HashSet<String>, now_ms: i64) -> AisUsage {
    summarize_since(jobs, active, now_ms, 0)
}

/// Same as `summarize`, but ignores jobs started before `since_account_ms` (account switch boundary, VSM #16)
/// or far in the future after a clock setback (P2-14).
pub fn summarize_since(jobs: &[AisJob], active: &HashSet<String>, now_ms: i64, since_account_ms: i64) -> AisUsage {
    let max_ts = now_ms.saturating_add(FUTURE_SLACK_MS);
    let mut sorted: Vec<&AisJob> = jobs.iter().filter(|j| j.started_ms >= since_account_ms && j.started_ms <= max_ts).collect();
    sorted.sort_by(|a, b| a.started_ms.cmp(&b.started_ms).then_with(|| a.id.cmp(&b.id)));
    let running = sorted.iter().filter(|j| is_running(j, active)).count() as u32;
    let last_at = sorted.last().map(|j| j.started_ms);

    let since = (now_ms - WINDOW_MS).max(since_account_ms);
    let mut by_model: Vec<(&str, Vec<&AisJob>)> = Vec::new();
    for j in sorted.iter().copied().filter(|j| j.started_ms > since) {
        let Some(m) = j.model.as_deref() else { continue };
        match by_model.iter_mut().find(|(k, _)| *k == m) {
            Some((_, list)) => list.push(j),
            None => by_model.push((m, vec![j])),
        }
    }
    let mut models: Vec<AisModel> = by_model.iter().filter_map(|(m, list)| model_row(m, list, active)).collect();
    models.sort_by(|a, b| b.last_at.cmp(&a.last_at).then_with(|| a.model.cmp(&b.model)));
    AisUsage { models, running, last_at }
}

/// A running ask rewrites its active file every 30 s (`lib/store.mjs` `startActive`); the lane itself
/// treats a beat older than 3 minutes as dead (`activeStatus`). A file left by a killed ask goes
/// stale the same way, so it never shows as running for good.
pub const ACTIVE_BEAT_STALE_MS: i64 = 180_000;

/// Ids with a fresh file in the active folder (`<id>.json`). Future timestamps after clock setback
/// are rejected (VSM #26).
fn active_ids(dir: &Path, now_ms: i64) -> HashSet<String> {
    let Ok(rd) = std::fs::read_dir(dir) else { return HashSet::new() };
    rd.flatten()
        .filter(|e| files::entry_stamp(e).is_some_and(|s| s.mtime_ms <= now_ms + FUTURE_SLACK_MS && now_ms - s.mtime_ms <= ACTIVE_BEAT_STALE_MS))
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.strip_suffix(".json").filter(|s| !s.is_empty()).map(str::to_string)
        })
        .collect()
}

/// Reads AIS jobs, re-reading a job.json only when its size or time changed and caching the
/// parent directory listing while unchanged.
pub struct AisReader {
    root: PathBuf,
    /// Per job folder: (stamp job.json was read at, parsed job, settled).
    jobs: HashMap<PathBuf, (Option<Stamp>, Option<AisJob>, bool)>,
    dir_stamp: Option<Option<Stamp>>,
    dir_scan_at: i64,
    recent_dirs: Vec<PathBuf>,
    /// job.json files actually opened, for the re-read test.
    reads: u64,
}

impl AisReader {
    pub fn new(harness_root: PathBuf) -> Self {
        Self { root: harness_root, jobs: HashMap::new(), dir_stamp: None, dir_scan_at: i64::MIN / 2, recent_dirs: Vec::new(), reads: 0 }
    }

    pub fn scan(&mut self, now_ms: i64) -> AisUsage {
        self.scan_since(now_ms, 0)
    }

    /// Re-reads changed job.json files only, skipping settled finished jobs and unchanged dirs.
    pub fn scan_since(&mut self, now_ms: i64, since_account_ms: i64) -> AisUsage {
        self.scan_activity(now_ms, since_account_ms).0
    }

    pub fn scan_activity(&mut self, now_ms: i64, since_account_ms: i64) -> (AisUsage, Vec<ChannelEvent>) {
        let jobs_root = self.root.join("work").join("aistudio-web-jobs");
        let dir_st = files::stamp(&jobs_root);
        let need_dir = self.dir_stamp != Some(dir_st)
            || now_ms - self.dir_scan_at >= DIR_SWEEP_MS
            || now_ms < self.dir_scan_at;
        if need_dir {
            self.dir_stamp = Some(dir_st);
            self.dir_scan_at = now_ms;
            self.recent_dirs = files::recent_dirs(&jobs_root, now_ms - RECENT_MS).into_iter().take(MAX_JOBS).map(|(d, _)| d).collect();
        }
        let mut seen = HashSet::with_capacity(self.recent_dirs.len());
        let mut parsed = Vec::new();
        for dir in self.recent_dirs.clone() {
            seen.insert(dir.clone());
            if let Some((_, Some(j), true)) = self.jobs.get(&dir) {
                parsed.push(j.clone());
                continue;
            }
            let path = dir.join("job.json");
            let st = files::stamp(&path);
            let job = match self.jobs.get(&dir) {
                Some((s, j, _)) if *s == st => j.clone(),
                _ => {
                    let dir_name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                    self.reads += 1;
                    let job = match files::read_json(&path) {
                        JsonRead::Ok(v) => parse_job(&v, &dir_name),
                        JsonRead::Corrupt => self.jobs.get(&dir).and_then(|(_, j, _)| j.clone()),
                        JsonRead::Missing => None,
                    };
                    let settled = job.as_ref().is_some_and(|j| j.outcome.is_some());
                    self.jobs.insert(dir.clone(), (st, job.clone(), settled));
                    job
                }
            };
            if let Some(j) = job {
                parsed.push(j);
            }
        }
        self.jobs.retain(|k, _| seen.contains(k));
        let active = active_ids(&self.root.join("state").join("gemini-web").join("active"), now_ms);
        let summary = summarize_since(&parsed, &active, now_ms, since_account_ms);
        let mut events = Vec::new();
        for job in parsed {
            if job.started_ms < since_account_ms
                || job.started_ms > now_ms.saturating_add(FUTURE_SLACK_MS)
                || job.started_ms <= now_ms.saturating_sub(WINDOW_MS) && !is_running(&job, &active)
            {
                continue;
            }
            events.push(ChannelEvent {
                channel: "ais",
                state: activity_state(&job, &active),
                source_id: job.source_id,
                source_title: None,
                match_path: job.match_path,
                input_path: job.input_path,
                started_at: job.started_ms,
                ended_at: job.finished_ms.filter(|t| *t >= job.started_ms && *t <= now_ms.saturating_add(FUTURE_SLACK_MS)),
                id: short(&job.id, 96),
                model: short(job.model.as_deref().unwrap_or("모델 미확인"), 64),
                title: None,
                note: None,
                node: None,
            });
        }
        (summary, events)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use crate::time::tests_support::iso;
    use serde_json::json;

    const NOW: i64 = 1_800_000_000_000;
    const H: i64 = 3_600_000;

    fn job(id: &str, model: &str, started: i64, outcome: Option<&str>) -> AisJob {
        AisJob { id: id.into(), model: Some(model.into()), started_ms: started, source_id: None, match_path: None, input_path: None, finished_ms: None, outcome: outcome.map(str::to_string), phase: Some(if outcome.is_some() { "wait" } else { "setup" }.into()) }
    }

    fn none() -> HashSet<String> {
        HashSet::new()
    }

    #[test]
    fn finished_without_outcome_is_not_running_even_with_leftover_heartbeat() {
        let record = json!({
            "id": "partial", "startedAt": iso(NOW - 6000), "finishedAt": iso(NOW - 1000),
            "requested": {"model":"gemini-4-carbon"}, "phase":"wait"
        });
        let job = parse_job(&record, "partial").unwrap();
        let active = HashSet::from(["partial".to_owned()]);
        assert_eq!(summarize(&[job], &active, NOW).running, 0);
    }

    #[test]
    fn activity_is_account_scoped_and_never_forwards_request_content() {
        let d = TempDir::new("ais-route");
        let now = crate::time::now_ms();
        for (i, delta) in [6000, 3000, 1500].into_iter().enumerate() {
            let record = json!({
                "id": format!("job-{i}"), "startedAt": iso(now - delta), "finishedAt": iso(now - 100),
                "model": {"readback":"gemini-4-neon"}, "requested":{"model":"gemini-4-carbon"},
                "question":"private-prompt", "answer":"private-response",
                "outcome": if i == 1 { "truncated" } else { "answered" }
            });
            d.write(&format!("work/aistudio-web-jobs/job-{i}/job.json"), &record.to_string());
        }
        let mut reader = AisReader::new(d.path().to_path_buf());
        let (summary, rows) = reader.scan_activity(now, now - 4500);
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r.model == "gemini-4-neon" && r.ended_at.is_some()));
        assert!(rows.iter().any(|r| r.id == "job-1" && r.state == "truncated"));
        assert!(!serde_json::to_string(&rows).unwrap().contains("private-"));
        assert!(!serde_json::to_string(&summary).unwrap().contains("job-"));
    }

    #[test]
    fn studio_uses_owned_brain_paths_but_does_not_export_the_path() {
        let id = "01234567-89ab-cdef-0123-456789abcdef";
        let path = format!("C:/home/.gemini/antigravity/brain/{id}/private-file.md");
        let job = parse_job(&json!({"startedAt":iso(NOW),"question":{"file":path},"answer":{"out":path}}),"j").unwrap();
        assert_eq!(job.source_id.as_deref(), Some(id));
        let conflicting = path.replace("01234567-", "11234567-");
        let other = parse_job(&json!({"startedAt":iso(NOW),"question":{"file":path},"answer":{"out":conflicting}}),"j").unwrap();
        assert_eq!(other.source_id, None);
        assert!(other.match_path.is_none() && other.input_path.is_none());
    }

    #[test]
    fn outcome_table() {
        for o in ["answered", "page_translated", "stalled", "timeout", "empty_answer", "model_error", "send_ambiguous"] {
            assert_eq!(classify_outcome(o, Some("wait")), Sent::Sent, "{o}");
        }
        for o in ["quota_exhausted", "model_busy", "permission_denied"] {
            assert_eq!(classify_outcome(o, Some("wait")), Sent::Refused, "{o}");
        }
        for o in [
            "not_sent",
            "page_incomplete",
            "api_key_selected",
            "api_key_unknown",
            "login_required",
            "busy",
            "model_paid",
            "model_missing",
            "model_unavailable",
            "chrome_down",
            "queue_timeout",
            "page_error",
            "something_new",
            "",
        ] {
            assert_eq!(classify_outcome(o, Some("setup")), Sent::NotSent, "{o}");
        }
        // Translated at setup: nothing was sent yet.
        assert_eq!(classify_outcome("page_translated", Some("setup")), Sent::NotSent);
        assert_eq!(classify_outcome("page_translated", None), Sent::Sent);
    }

    #[test]
    fn labels() {
        assert_eq!(model_label("gemini-4-argon"), "Argon");
        assert_eq!(model_label("gemini-4-neon"), "Neon");
        assert_eq!(model_label("gemini-2.5-pro"), "Pro");
        assert_eq!(model_label("gemini-3-pro-preview"), "gemini-3-pro-…");
        assert_eq!(model_label("flash"), "flash");
    }

    #[test]
    fn id_time() {
        assert_eq!(id_time_ms("20261123133359-860072"), parse_iso_ms("2026-11-23T13:33:59Z"));
        assert_eq!(id_time_ms("2026112313335"), None);
        assert_eq!(id_time_ms("2026112313335x-860072"), None);
        assert_eq!(id_time_ms("20261323133359-860072"), None, "month 13");
    }

    #[test]
    fn parse_prefers_readback_then_requested_then_id_time() {
        let v = json!({"id": "20261123133359-860072", "startedAt": "2026-11-23T13:33:59.494Z", "phase": "wait",
            "requested": {"model": "gemini-4-neon"}, "model": {"ok": true, "readback": "gemini-4-argon"}, "outcome": "model_busy"});
        let j = parse_job(&v, "x").unwrap();
        assert_eq!(j.model.as_deref(), Some("gemini-4-argon"));
        assert_eq!(j.started_ms, parse_iso_ms("2026-11-23T13:33:59.494Z").unwrap());
        assert_eq!(j.outcome.as_deref(), Some("model_busy"));
        // Model check failed: no readback, the requested model stands.
        let v = json!({"id": "20261123133359-860072", "requested": {"model": "gemini-4-neon"}, "model": {"ok": false}});
        let j = parse_job(&v, "x").unwrap();
        assert_eq!(j.model.as_deref(), Some("gemini-4-neon"));
        assert_eq!(j.started_ms, id_time_ms("20261123133359-860072").unwrap(), "no startedAt: the id's time");
        assert_eq!(j.outcome, None);
        // No time anywhere, or not an object: skipped.
        assert_eq!(parse_job(&json!({"id": "abc"}), "abc"), None);
        assert_eq!(parse_job(&json!([1, 2]), "20261123133359-860072"), None);
    }

    #[test]
    fn window_is_24_hours_by_start() {
        let jobs = [
            job("a", "gemini-4-argon", NOW - WINDOW_MS, Some("answered")),
            job("b", "gemini-4-argon", NOW - WINDOW_MS + 1, Some("answered")),
            job("c", "gemini-4-neon", NOW - 30 * H, Some("answered")),
        ];
        let u = summarize(&jobs, &none(), NOW);
        assert_eq!(u.models.len(), 1, "neon was last tried 30 hours ago");
        assert_eq!(u.models[0].sent_24h, 1, "exactly 24 hours ago is outside");
        assert_eq!(u.last_at, Some(NOW - WINDOW_MS + 1));
    }

    #[test]
    fn counts_and_order() {
        let jobs = [
            job("1", "gemini-4-argon", NOW - 5 * H, Some("answered")),
            job("2", "gemini-4-argon", NOW - 4 * H, Some("timeout")),
            job("3", "gemini-4-argon", NOW - 3 * H, Some("model_busy")),
            job("4", "gemini-4-argon", NOW - 2 * H, Some("login_required")),
            job("5", "gemini-4-neon", NOW - H, Some("permission_denied")),
        ];
        let u = summarize(&jobs, &none(), NOW);
        assert_eq!(u.models.iter().map(|m| m.label.as_str()).collect::<Vec<_>>(), vec!["Neon", "Argon"], "latest attempt first");
        let argon = &u.models[1];
        assert_eq!((argon.sent_24h, argon.refused_24h), (2, 1));
        assert_eq!(argon.state, AisState::Failed, "last finished was not sent");
        assert_eq!(argon.last_outcome.as_deref(), Some("login_required"));
        assert_eq!(argon.last_at, NOW - 2 * H);
        assert_eq!((u.models[0].refused_24h, u.models[0].state), (1, AisState::Failed), "permission_denied is a failure");
        assert_eq!(u.running, 0);
    }

    #[test]
    fn state_decisions() {
        let m = "gemini-4-argon";
        let state = |jobs: &[AisJob]| summarize(jobs, &none(), NOW).models[0].state;
        assert_eq!(state(&[job("1", m, NOW - 3 * H, Some("quota_exhausted"))]), AisState::Exhausted);
        assert_eq!(state(&[job("1", m, NOW - 3 * H, Some("quota_exhausted")), job("2", m, NOW - H, Some("answered"))]), AisState::Ok, "answered after the stop");
        assert_eq!(state(&[job("1", m, NOW - 3 * H, Some("quota_exhausted")), job("2", m, NOW - H, Some("model_busy"))]), AisState::Exhausted, "still no answer since the stop");
        assert_eq!(state(&[job("1", m, NOW - 3 * H, Some("answered")), job("2", m, NOW - H, Some("model_busy"))]), AisState::Busy);
        assert_eq!(state(&[job("1", m, NOW - 3 * H, Some("answered")), job("2", m, NOW - H, Some("quota_exhausted")), job("3", m, NOW - 1000, Some("stalled"))]), AisState::Exhausted);
        assert_eq!(state(&[job("1", m, NOW - 3 * H, Some("answered")), job("2", m, NOW - H, Some("empty_answer"))]), AisState::Failed);
        // A job with no outcome and no active file (killed) is not running and has no outcome.
        let u = summarize(&[job("1", m, NOW - 3 * H, Some("answered")), job("2", m, NOW - H, None)], &none(), NOW);
        assert_eq!((u.models[0].state, u.models[0].last_outcome.as_deref(), u.models[0].last_at), (AisState::Ok, Some("answered"), NOW - H));
        let u = summarize(&[job("1", m, NOW - H, None)], &none(), NOW);
        assert_eq!((u.models[0].state, u.models[0].last_outcome.as_deref()), (AisState::Failed, None));
    }

    #[test]
    fn running_needs_active_file_and_no_outcome() {
        let m = "gemini-4-argon";
        let active: HashSet<String> = ["2".to_string(), "3".to_string()].into_iter().collect();
        let jobs = [job("1", m, NOW - 3 * H, Some("quota_exhausted")), job("2", m, NOW - 60_000, None), job("3", "gemini-4-neon", NOW - 30_000, Some("answered"))];
        let u = summarize(&jobs, &active, NOW);
        assert_eq!(u.running, 1, "an outcome wins over a leftover active file");
        let argon = u.models.iter().find(|x| x.model == m).unwrap();
        assert_eq!(argon.state, AisState::Running);
        assert_eq!(argon.last_outcome.as_deref(), Some("quota_exhausted"));
        assert_eq!(u.models.iter().find(|x| x.model == "gemini-4-neon").unwrap().state, AisState::Ok);
    }

    #[test]
    fn jobs_without_a_model_count_only_as_attempts() {
        let mut j = job("1", "x", NOW - H, Some("chrome_down"));
        j.model = None;
        let u = summarize(&[j], &none(), NOW);
        assert!(u.models.is_empty());
        assert_eq!(u.last_at, Some(NOW - H));
    }

    #[test]
    fn missing_folder_is_empty() {
        let d = TempDir::new("ais-none");
        let mut r = AisReader::new(d.path().to_path_buf());
        assert_eq!(r.scan(NOW), AisUsage { models: Vec::new(), running: 0, last_at: None });
    }

    #[test]
    fn reader_end_to_end_and_rereads_only_changed_files() {
        let d = TempDir::new("ais");
        let now = crate::time::now_ms();
        let jid = |n: u32| format!("20261123133359-00000{n}");
        let w = |n: u32, v: &Value| d.write(&format!("work/aistudio-web-jobs/{}/job.json", jid(n)), &v.to_string());
        w(
            1,
            &json!({"id": jid(1), "tool": "aistudio_web", "startedAt": iso(now - 2 * H), "phase": "wait", "requested": {"model": "gemini-4-neon"}, "model": {"ok": true, "readback": "gemini-4-neon"}, "outcome": "model_busy", "exit": 4, "finishedAt": iso(now - 2 * H + 40_000)}),
        );
        w(2, &json!({"id": jid(2), "startedAt": iso(now - 60_000), "phase": "wait", "requested": {"model": "gemini-4-argon"}, "model": {"ok": true, "readback": "gemini-4-argon"}}));
        d.write(&format!("work/aistudio-web-jobs/{}/job.json", jid(3)), "{\"id\": \"half");
        d.write(&format!("state/gemini-web/active/{}.json", jid(2)), "{}");
        d.write(&format!("state/gemini-web/active/{}.json", jid(1)), "{}");
        d.write("state/gemini-web/active/gemini-other.json", "{}");

        let mut r = AisReader::new(d.path().to_path_buf());
        let u = r.scan(now);
        assert_eq!(r.reads, 3);
        assert_eq!(u.running, 1, "job 1 has an outcome; the web Gemini active file is not an AIS job");
        assert_eq!(u.models.len(), 2);
        assert_eq!((u.models[0].label.as_str(), u.models[0].state), ("Argon", AisState::Running));
        assert_eq!((u.models[1].label.as_str(), u.models[1].state, u.models[1].refused_24h), ("Neon", AisState::Busy, 1));
        assert_eq!(u.last_at, Some(now - 60_000));
        // A killed ask leaves its active file behind; once its beat is over 3 minutes old it is not running.
        assert_eq!(r.scan(now + ACTIVE_BEAT_STALE_MS + 60_000).running, 0);

        // Nothing changed: nothing is opened again, and the answer is the same.
        assert_eq!(r.scan(now), u);
        assert_eq!(r.reads, 3);

        // Job 2 ends: only its file is read again.
        w(
            2,
            &json!({"id": jid(2), "startedAt": iso(now - 60_000), "phase": "wait", "requested": {"model": "gemini-4-argon"}, "model": {"ok": true, "readback": "gemini-4-argon"}, "outcome": "answered", "exit": 0, "finishedAt": iso(now)}),
        );
        let u = r.scan(now);
        assert_eq!(r.reads, 4);
        assert_eq!(u.running, 0, "outcome written while the active file is still there");
        assert_eq!((u.models[0].state, u.models[0].sent_24h), (AisState::Ok, 1));

        // Rewritten half way: the last good read stands.
        d.write(&format!("work/aistudio-web-jobs/{}/job.json", jid(2)), "{\"id\": \"2026");
        let again = r.scan(now);
        assert_eq!(again, u);
    }
}
