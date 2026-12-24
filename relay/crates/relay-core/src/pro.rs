//! Web GPT-6 Pro chats counted against the weekly cap (user 2026-10-27).
//!
//! Performance & VSM fixes (2026-12-02):
//! - Reject `period < 60_000` (min 1 minute) so tiny `period_days` cannot trigger division-by-zero panic (VSM #08).
//! - Cache `status_dir` directory stamp + 30s safety sweep instead of enumerating 1,484+ COS files every 3s.
//! - Expose `read_config` / `save_config` so Relay's settings panel can edit the weekly cap & reset directly.

use crate::files::{self, JsonRead, Stamp};
use crate::state::ProCount;
use crate::time::{parse_iso_ms, parse_kst_run_id_ms};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const DAY_MS: i64 = 24 * 3600 * 1000;
const MIN_PERIOD_MS: i64 = 60_000;
const DIR_SAFETY_SWEEP_MS: i64 = 30_000;

#[derive(Debug, Clone, PartialEq)]
struct Window {
    cap: u32,
    reset_at: i64,
    period: i64,
    by_plan: HashMap<String, Option<u32>>,
}

/// Editable view of `pro-window.json` for Relay's settings UI.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ProWindowConfig {
    pub cap: u32,
    pub reset_at: i64,
    pub period_days: f64,
    #[serde(default)]
    pub caps_by_plan: HashMap<String, Option<u32>>,
}

fn parse_window(v: &Value) -> Option<Window> {
    let cap = v["cap"].as_u64().filter(|&c| c > 0 && c <= 10_000)? as u32;
    let reset_at = v["reset_at"].as_i64().or_else(|| v["reset_at"].as_str().and_then(parse_iso_ms))?;
    let days = v["period_days"].as_f64().unwrap_or(7.0);
    if !days.is_finite() || !(days > 0.0 && days <= 366.0) {
        return None;
    }
    let period = (days * DAY_MS as f64).round() as i64;
    if period < MIN_PERIOD_MS {
        return None;
    }
    let by_plan = v["caps_by_plan"]
        .as_object()
        .map(|m| m.iter().filter(|(_, c)| c.is_null() || c.as_u64().is_some_and(|n| n <= 10_000)).map(|(k, c)| (k.to_lowercase(), c.as_u64().map(|n| n as u32))).collect())
        .unwrap_or_default();
    Some(Window { cap, reset_at, period, by_plan })
}

pub fn config_path(harness_root: &Path) -> PathBuf {
    harness_root.join("state").join("relay").join("pro-window.json")
}

/// Reads the current `pro-window.json` for UI display/editing.
pub fn read_config(harness_root: &Path) -> Option<ProWindowConfig> {
    let v = files::read_json(&config_path(harness_root)).ok()?;
    let w = parse_window(&v)?;
    Some(ProWindowConfig {
        cap: w.cap,
        reset_at: w.reset_at,
        period_days: w.period as f64 / DAY_MS as f64,
        caps_by_plan: w.by_plan,
    })
}

/// Updates `cap`, `reset_at`, and `period_days` in `pro-window.json` while preserving `caps_by_plan`
/// and any other fields already present. When `active_plan` is supplied (e.g. `"pro"` or `"prolite"`),
/// updates its entry in `caps_by_plan` as well so the edit takes effect immediately for that plan.
pub fn save_config(harness_root: &Path, cfg: &ProWindowConfig, active_plan: Option<&str>) -> Result<(), String> {
    if cfg.cap == 0 || cfg.cap > 10_000 {
        return Err("주간 한도는 1~10,000 사이여야 해요".into());
    }
    if !cfg.period_days.is_finite() || cfg.period_days <= 0.0 || cfg.period_days > 366.0 || (cfg.period_days * DAY_MS as f64) < MIN_PERIOD_MS as f64 {
        return Err("초기화 주기는 최소 1분 이상, 366일 이하여야 해요".into());
    }
    let path = config_path(harness_root);
    let mut root = match files::read_json(&path) {
        JsonRead::Ok(Value::Object(m)) => m,
        JsonRead::Missing => serde_json::Map::new(),
        JsonRead::Corrupt | JsonRead::Ok(_) => {
            return Err("기존 pro-window.json 이 손상돼 안전하게 저장을 중단했어요".into());
        }
    };
    root.insert("cap".into(), serde_json::json!(cfg.cap));
    root.insert("reset_at".into(), serde_json::json!(cfg.reset_at));
    root.insert("period_days".into(), serde_json::json!(cfg.period_days));
    if let Some(plan) = active_plan.map(str::trim).filter(|s| !s.is_empty()) {
        let key = plan.to_lowercase();
        let map = match root.get_mut("caps_by_plan") {
            Some(Value::Object(m)) => m,
            _ => {
                root.insert("caps_by_plan".into(), Value::Object(serde_json::Map::new()));
                root.get_mut("caps_by_plan").and_then(Value::as_object_mut).expect("inserted object")
            }
        };
        let target = map
            .keys()
            .find(|k| k.eq_ignore_ascii_case(&key) || crate::usage::plan_label(k).eq_ignore_ascii_case(&key))
            .cloned()
            .unwrap_or(key);
        map.insert(target, serde_json::json!(cfg.cap));
    }
    let mut bytes = serde_json::to_vec_pretty(&Value::Object(root)).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    files::write_atomic(&path, &bytes).map_err(|e| format!("pro-window.json 저장 실패: {e}"))
}

/// The window `now` falls in. Before the first reset (clock set back) it is the first window.
fn current(w: &Window, now: i64) -> (i64, i64) {
    let k = if now > w.reset_at { (now - w.reset_at) / w.period } else { 0 };
    let since = w.reset_at + k * w.period;
    (since, since + w.period)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProEntry {
    /// Non-empty normalized dedup keys identifying this single Pro send (`job:<id>` aliases, or
    /// `conv:<conversationId>` only when no job id exists).
    keys: Vec<String>,
    sent_at: i64,
}

fn push_key(keys: &mut Vec<String>, prefix: &str, v: &Value) {
    if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
        let k = format!("{prefix}:{s}");
        if !keys.contains(&k) {
            keys.push(k);
        }
    }
}

fn pro_sent_at(v: &Value, mtime: i64) -> Option<ProEntry> {
    let model = v["model"].as_str().unwrap_or("").to_lowercase();
    let pro = v["reasoningEffort"].as_str().is_some_and(|e| e.eq_ignore_ascii_case("pro")) || model.contains("pro");
    let conv = v["conversationId"].as_str().map(str::trim).filter(|c| !c.is_empty())?;
    if !pro {
        return None;
    }
    let mut keys = Vec::new();
    push_key(&mut keys, "job", &v["id"]);
    if keys.is_empty() {
        keys.push(format!("conv:{conv}"));
    }
    let sent_at = v["acceptedAt"].as_i64().or(v["updatedAt"].as_i64()).unwrap_or(mtime);
    Some(ProEntry { keys, sent_at })
}

fn remote_pro_sent_at(v: &Value, job: Option<&Value>, run_dir_name: &str, mtime: i64) -> Option<ProEntry> {
    if v["state"].as_str() == Some("fallback") {
        return None;
    }
    let model = v["model"]
        .as_str()
        .or_else(|| job.and_then(|j| j["observedModel"]["model"].as_str().or(j["model"].as_str())))
        .unwrap_or("")
        .to_lowercase();
    let pro = v["effort"].as_str().is_some_and(|e| e.eq_ignore_ascii_case("pro"))
        || job.and_then(|j| j["observedModel"]["reasoningEffort"].as_str().or(j["effort"].as_str())).is_some_and(|e| e.eq_ignore_ascii_case("pro"))
        || model.contains("pro");
    let conv = v["conversationId"]
        .as_str()
        .or_else(|| job.and_then(|j| j["conversationId"].as_str()))
        .map(str::trim)
        .filter(|c| !c.is_empty())?;
    if !pro {
        return None;
    }
    let mut keys = Vec::new();
    push_key(&mut keys, "job", &v["initialJobId"]);
    push_key(&mut keys, "job", &v["jobId"]);
    if let Some(j) = job {
        push_key(&mut keys, "job", &j["id"]);
        push_key(&mut keys, "job", &j["retriedFrom"]);
    }
    if keys.is_empty() {
        keys.push(format!("conv:{conv}"));
    }
    let run_id = v["runId"].as_str().unwrap_or(run_dir_name);
    // Prefer actual send/acceptance timestamp (`acceptedAt` / `job.createdAt`) over run-folder
    // creation time so sends crossing a weekly reset boundary are counted in the right window.
    let sent_at = v["acceptedAt"]
        .as_i64()
        .or_else(|| job.and_then(|j| j["acceptedAt"].as_i64().or(j["createdAt"].as_i64())))
        .or_else(|| parse_kst_run_id_ms(run_id))
        .or_else(|| v["updatedAtMs"].as_i64())
        .unwrap_or(mtime);
    Some(ProEntry { keys, sent_at })
}

/// Order-independent deduplicated count of Pro sends within `[since, now + 60s]`.
/// Entries sharing any job-ID alias (e.g. local `id=job-B` and remote `initialJobId=job-A, jobId=job-B`)
/// collapse into a single component.
fn count_unique_pro<'a>(entries: impl Iterator<Item = &'a ProEntry>, since: i64, now: i64) -> u32 {
    let eligible: Vec<&ProEntry> = entries
        .filter(|e| !e.keys.is_empty() && e.sent_at >= since && e.sent_at <= now + 60_000)
        .collect();
    if eligible.is_empty() {
        return 0;
    }
    let mut parent: Vec<usize> = (0..eligible.len()).collect();
    fn find(parent: &mut [usize], mut x: usize) -> usize {
        while parent[x] != x {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        x
    }
    let mut owner: HashMap<&str, usize> = HashMap::new();
    for (idx, e) in eligible.iter().enumerate() {
        for k in &e.keys {
            if let Some(&first) = owner.get(k.as_str()) {
                let ra = find(&mut parent, first);
                let rb = find(&mut parent, idx);
                if ra != rb {
                    parent[rb] = ra;
                }
            } else {
                owner.insert(k.as_str(), idx);
            }
        }
    }
    let mut roots = HashSet::new();
    for i in 0..eligible.len() {
        roots.insert(find(&mut parent, i));
    }
    roots.len() as u32
}

type RemoteStampPair = (Stamp, Option<Stamp>);

pub struct ProCounter {
    config: PathBuf,
    status_dir: PathBuf,
    remote_dir: PathBuf,
    window: Option<(Option<Stamp>, Option<Window>)>,
    /// Local status file → (stamp, parsed ProEntry).
    seen: HashMap<PathBuf, (Stamp, Option<ProEntry>)>,
    /// Remote receipt file → ((receipt stamp, optional job.json stamp), parsed ProEntry).
    remote_seen: HashMap<PathBuf, (RemoteStampPair, Option<ProEntry>)>,
    dir_stamp: Option<Option<Stamp>>,
    remote_dir_stamp: Option<Option<Stamp>>,
    last_dir_scan: i64,
    last_since: i64,
    cached_used: u32,
}

impl ProCounter {
    pub fn new(home: &Path, harness_root: &Path) -> Self {
        ProCounter {
            config: config_path(harness_root),
            status_dir: home.join("AppData").join("Roaming").join("chat-on-steroids").join("inbox").join("status"),
            remote_dir: harness_root.join("work").join("pro-review-remote"),
            window: None,
            seen: HashMap::new(),
            remote_seen: HashMap::new(),
            dir_stamp: None,
            remote_dir_stamp: None,
            last_dir_scan: i64::MIN / 2,
            last_since: i64::MIN,
            cached_used: 0,
        }
    }

    /// Forces immediate re-read of `pro-window.json` and recount on the next scan (P2-07).
    pub fn invalidate(&mut self) {
        self.window = None;
        self.dir_stamp = None;
        self.remote_dir_stamp = None;
        self.last_since = i64::MIN;
    }

    fn window(&mut self) -> Option<Window> {
        let st = files::stamp(&self.config);
        if let Some((prev, w)) = &self.window {
            if *prev == st {
                return w.clone();
            }
        }
        match files::read_json(&self.config) {
            JsonRead::Ok(v) => self.window = Some((st, parse_window(&v))),
            JsonRead::Corrupt => return self.window.as_ref().and_then(|(_, w)| w.clone()),
            JsonRead::Missing => self.window = Some((None, None)),
        }
        self.window.as_ref().and_then(|(_, w)| w.clone())
    }

    pub fn scan(&mut self, now: i64, plan: Option<&str>) -> Option<ProCount> {
        let w = self.window()?;
        let plan = plan.map(str::to_lowercase);
        let cap = match plan.as_deref().and_then(|p| w.by_plan.get(p)) {
            Some(Some(0)) => return None,
            Some(c) => *c,
            None => Some(w.cap),
        };
        let (since, resets_at) = current(&w, now);
        let dir_st = files::stamp(&self.status_dir);
        let rdir_st = files::stamp(&self.remote_dir);
        let dir_changed = self.dir_stamp != Some(dir_st) || self.remote_dir_stamp != Some(rdir_st);
        let window_changed = self.last_since != since;
        let sweep_due = now - self.last_dir_scan >= DIR_SAFETY_SWEEP_MS || now < self.last_dir_scan;

        if dir_changed || window_changed || sweep_due {
            self.dir_stamp = Some(dir_st);
            self.remote_dir_stamp = Some(rdir_st);
            self.last_dir_scan = now;
            self.last_since = since;

            let mut alive = HashMap::with_capacity(self.seen.len());
            for entry in std::fs::read_dir(&self.status_dir).into_iter().flatten().flatten() {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some("json") {
                    continue;
                }
                let Some(st) = files::entry_stamp(&entry) else { continue };
                if st.mtime_ms < since {
                    continue;
                }
                match self.seen.get(&path) {
                    Some((s, sent)) if *s == st => {
                        alive.insert(path, (*s, sent.clone()));
                    }
                    prev => match files::read_json(&path) {
                        JsonRead::Ok(v) => {
                            let sent = pro_sent_at(&v, st.mtime_ms);
                            alive.insert(path, (st, sent));
                        }
                        JsonRead::Corrupt => {
                            // Keep previous good reading AND old stamp so next scan retries once unlocked.
                            if let Some((old_s, old_sent)) = prev {
                                alive.insert(path, (*old_s, old_sent.clone()));
                            }
                        }
                        JsonRead::Missing => {}
                    },
                }
            }
            self.seen = alive;

            // Remote COS receipts (`work/pro-review-remote/<runId>/receipt.json`, e.g. --node oldlap).
            // Check each `receipt.json` stamp directly rather than filtering by parent dir mtime
            // because in-place file rewrites on Windows do not always advance the parent directory's mtime.
            let mut r_alive = HashMap::with_capacity(self.remote_seen.len());
            for entry in std::fs::read_dir(&self.remote_dir).into_iter().flatten().flatten() {
                let Some(ft) = entry.file_type().ok() else { continue };
                if !ft.is_dir() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if name == "by-job" || name.starts_with('_') {
                    continue;
                }
                let receipt = entry.path().join("receipt.json");
                let Some(st) = files::stamp(&receipt) else { continue };
                if st.mtime_ms < since {
                    continue;
                }
                let job_path = entry.path().join("job.json");
                let jst = files::stamp(&job_path);
                let pair = (st, jst);
                match self.remote_seen.get(&receipt) {
                    Some((s, sent)) if *s == pair => {
                        r_alive.insert(receipt, (*s, sent.clone()));
                    }
                    prev => match files::read_json(&receipt) {
                        JsonRead::Ok(v) => {
                            let job_val = if jst.is_some() {
                                match files::read_json(&job_path) {
                                    JsonRead::Ok(jv) => Some(jv),
                                    JsonRead::Corrupt => {
                                        // Retry once job.json finishes writing.
                                        if let Some((old_s, old_sent)) = prev {
                                            r_alive.insert(receipt, (*old_s, old_sent.clone()));
                                        }
                                        continue;
                                    }
                                    JsonRead::Missing => None,
                                }
                            } else {
                                None
                            };
                            let sent = remote_pro_sent_at(&v, job_val.as_ref(), &name, st.mtime_ms);
                            r_alive.insert(receipt, (pair, sent));
                        }
                        JsonRead::Corrupt => {
                            if let Some((old_s, old_sent)) = prev {
                                r_alive.insert(receipt, (*old_s, old_sent.clone()));
                            }
                        }
                        JsonRead::Missing => {}
                    },
                }
            }
            self.remote_seen = r_alive;
        } else {
            // Fast path: re-stat only files already inside the current window.
            // Never advance `*old_st` on `JsonRead::Corrupt` so locked files retry on the next tick (COS P1 #7).
            for (path, (old_st, sent)) in &mut self.seen {
                if let Some(st) = files::stamp(path) {
                    if st != *old_st {
                        match files::read_json(path) {
                            JsonRead::Ok(v) => {
                                *old_st = st;
                                *sent = pro_sent_at(&v, st.mtime_ms);
                            }
                            JsonRead::Missing => {
                                *old_st = st;
                                *sent = None;
                            }
                            JsonRead::Corrupt => {}
                        }
                    }
                }
            }
            for (path, (old_pair, sent)) in &mut self.remote_seen {
                if let Some(st) = files::stamp(path) {
                    let job_path = path.parent().map(|p| p.join("job.json"));
                    let jst = job_path.as_deref().and_then(files::stamp);
                    let pair = (st, jst);
                    if pair != *old_pair {
                        let run_name = path.parent().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                        match files::read_json(path) {
                            JsonRead::Ok(v) => {
                                let job_val = match job_path.as_deref().filter(|_| jst.is_some()).map(files::read_json) {
                                    Some(JsonRead::Ok(jv)) => Some(jv),
                                    Some(JsonRead::Corrupt) => continue,
                                    _ => None,
                                };
                                *old_pair = pair;
                                *sent = remote_pro_sent_at(&v, job_val.as_ref(), &run_name, st.mtime_ms);
                            }
                            JsonRead::Missing => {
                                *old_pair = pair;
                                *sent = None;
                            }
                            JsonRead::Corrupt => {}
                        }
                    }
                }
            }
        }
        let all = self
            .seen
            .values()
            .filter_map(|(_, e)| e.as_ref())
            .chain(self.remote_seen.values().filter_map(|(_, e)| e.as_ref()));
        let used = count_unique_pro(all, since, now);
        self.cached_used = used;
        Some(ProCount { used, cap, plan: plan.map(|p| crate::usage::plan_label(&p)), since, resets_at })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use crate::time::tests_support::iso;
    use serde_json::json;

    const STATUS: &str = "AppData/Roaming/chat-on-steroids/inbox/status";

    fn counter(d: &TempDir) -> ProCounter {
        ProCounter::new(d.path(), &d.path().join(".ai-harness"))
    }

    fn status(d: &TempDir, id: &str, model: &str, conv: Option<&str>, accepted: i64) {
        d.write(&format!("{STATUS}/{id}.json"), &json!({"id": id, "state": if conv.is_some() { "sent" } else { "failed" }, "conversationId": conv, "model": model, "reasoningEffort": if model.contains("pro") { "pro" } else { "xhigh" }, "acceptedAt": accepted}).to_string());
    }

    #[test]
    fn counts_only_pro_requests_that_went_out_after_the_reset() {
        let d = TempDir::new("pro-count");
        let now = crate::time::now_ms();
        let reset = now - 3_600_000;
        d.write(".ai-harness/state/relay/pro-window.json", &json!({"cap": 50, "reset_at": iso(reset)}).to_string());
        status(&d, "a", "gpt-6-pro", Some("conv-a"), reset + 60_000);
        status(&d, "b", "gpt-6-pro", Some("conv-b"), reset + 120_000);
        status(&d, "c", "gpt-6-pro", None, reset + 180_000);
        status(&d, "d", "gpt-6-thinking", Some("conv-d"), reset + 240_000);
        status(&d, "e", "gpt-6-pro", Some("conv-e"), reset - 60_000);
        d.write(&format!("{STATUS}/f.json"), "{\"model\": \"gpt-6-pro\", \"conv");
        let mut c = counter(&d);
        let p = c.scan(now, None).expect("cap set up");
        assert_eq!((p.used, p.cap, p.since, p.resets_at), (2, Some(50), reset, reset + 7 * DAY_MS));
        status(&d, "c", "gpt-6-pro", Some("conv-c"), reset + 180_000);
        assert_eq!(c.scan(now, None).unwrap().used, 3);
    }

    #[test]
    fn cap_follows_the_codex_plan() {
        let d = TempDir::new("pro-plan");
        let now = crate::time::now_ms();
        d.write(".ai-harness/state/relay/pro-window.json", &json!({"cap": 50, "reset_at": iso(now - 3_600_000), "caps_by_plan": {"plus": 0, "prolite": 50, "pro": 100, "promax": null}}).to_string());
        status(&d, "a", "gpt-6-pro", Some("conv-a"), now - 60_000);
        let mut c = counter(&d);
        assert_eq!(c.scan(now, Some("pro")).map(|p| (p.cap, p.plan)), Some((Some(100), Some("Pro 200".into()))));
        assert_eq!(c.scan(now, Some("PROMAX")).map(|p| (p.used, p.cap)), Some((1, None)));
        assert_eq!(c.scan(now, Some("plus")), None);
        assert_eq!(c.scan(now, Some("team")).map(|p| p.cap), Some(Some(50)));
        assert_eq!(c.scan(now, None).map(|p| p.cap), Some(Some(50)));
    }

    #[test]
    fn window_rolls_forward_and_rejects_tiny_period() {
        let d = TempDir::new("pro-roll");
        let mut c = counter(&d);
        assert_eq!(c.scan(crate::time::now_ms(), None), None);
        let w = Window { cap: 50, reset_at: 1_000, period: 7 * DAY_MS, by_plan: HashMap::new() };
        assert_eq!(current(&w, 1_000 + 7 * DAY_MS + 5), (1_000 + 7 * DAY_MS, 1_000 + 14 * DAY_MS));
        assert_eq!(current(&w, 500), (1_000, 1_000 + 7 * DAY_MS));
        assert_eq!(parse_window(&json!({"cap": 0, "reset_at": 1})), None);
        assert_eq!(parse_window(&json!({"cap": 50, "reset_at": 1, "period_days": 1e-12})), None, "VSM #08: tiny period_days must not divide by zero");
        assert_eq!(parse_window(&json!({"cap": 50, "reset_at": 1, "period_days": 1})).map(|w| w.period), Some(DAY_MS));
    }

    #[test]
    fn save_config_preserves_caps_by_plan() {
        let d = TempDir::new("pro-save");
        let root = d.path().join(".ai-harness");
        d.write(".ai-harness/state/relay/pro-window.json", &json!({"cap": 50, "reset_at": 1000, "caps_by_plan": {"pro": 100, "prolite": 50}}).to_string());
        save_config(&root, &ProWindowConfig { cap: 80, reset_at: 2000, period_days: 7.0, caps_by_plan: HashMap::new() }, None).unwrap();
        let raw = files::read_json(&config_path(&root)).ok().unwrap();
        assert_eq!(raw["cap"], 80);
        assert_eq!(raw["reset_at"], 2000);
        assert_eq!(raw["caps_by_plan"]["pro"], 100);
        // Passing the display label ("Pro 200") updates the matching plan key ("pro") while keeping others intact.
        save_config(&root, &ProWindowConfig { cap: 120, reset_at: 3000, period_days: 7.0, caps_by_plan: HashMap::new() }, Some("Pro 200")).unwrap();
        let raw2 = files::read_json(&config_path(&root)).ok().unwrap();
        assert_eq!(raw2["caps_by_plan"]["pro"], 120);
        assert_eq!(raw2["caps_by_plan"]["prolite"], 50);
    }

    #[test]
    fn counts_remote_oldlap_pro_and_dedups_by_job_id() {
        let d = TempDir::new("pro-remote");
        let now = crate::time::now_ms();
        let reset = now - 3_600_000;
        d.write(".ai-harness/state/relay/pro-window.json", &json!({"cap": 50, "reset_at": iso(reset)}).to_string());
        // Local Pro request with job id `job-shared`
        status(&d, "job-shared", "gpt-6-pro", Some("conv-local"), reset + 60_000);
        // Remote Pro with SAME jobId (deduped) + distinct remote Pro + non-pro xhigh + unconfirmed submitting
        d.write(
            ".ai-harness/work/pro-review-remote/run-dup/receipt.json",
            &json!({"runId": "run-dup", "jobId": "job-shared", "effort": "pro", "conversationId": "conv-local", "updatedAtMs": reset + 65_000}).to_string(),
        );
        d.write(
            ".ai-harness/work/pro-review-remote/run-oldlap-1/receipt.json",
            &json!({"runId": "run-oldlap-1", "jobId": "job-remote-1", "effort": "pro", "model": null, "conversationId": "conv-r1", "updatedAtMs": reset + 120_000}).to_string(),
        );
        d.write(
            ".ai-harness/work/pro-review-remote/run-oldlap-sol/receipt.json",
            &json!({"runId": "run-oldlap-sol", "jobId": "job-remote-2", "effort": "xhigh", "model": "gpt-6-2-thinking", "conversationId": "conv-r2", "updatedAtMs": reset + 130_000}).to_string(),
        );
        d.write(
            ".ai-harness/work/pro-review-remote/run-oldlap-pending/receipt.json",
            &json!({"runId": "run-oldlap-pending", "jobId": "job-remote-3", "effort": "pro", "state": "submitting", "updatedAtMs": reset + 140_000}).to_string(),
        );
        let mut c = counter(&d);
        let p = c.scan(now, None).unwrap();
        assert_eq!(p.used, 2, "1 local + 1 distinct remote Pro (duplicate jobId deduped, xhigh and submitting excluded)");
    }

    #[test]
    fn remote_pro_alias_dedup_empty_initial_boundary_and_fast_path_corrupt_retry() {
        let d = TempDir::new("pro-cos-fixes");
        let now = crate::time::now_ms();
        let reset = now - 3_600_000;
        d.write(".ai-harness/state/relay/pro-window.json", &json!({"cap": 50, "reset_at": iso(reset)}).to_string());

        // COS P2 #15: local has `job-B`, remote has `initialJobId=job-A` + `jobId=job-B` → must dedup to 1.
        status(&d, "job-B", "gpt-6-pro", Some("conv-x"), reset + 60_000);
        d.write(
            ".ai-harness/work/pro-review-remote/run-alias/receipt.json",
            &json!({"runId": "run-alias", "initialJobId": "job-A", "jobId": "job-B", "effort": "pro", "conversationId": "conv-x", "updatedAtMs": reset + 65_000}).to_string(),
        );
        // COS P2 #15: empty `initialJobId: ""` must still pick up `jobId: "job-C"` (and dedup with local `job-C`).
        status(&d, "job-C", "gpt-6-pro", Some("conv-c"), reset + 70_000);
        d.write(
            ".ai-harness/work/pro-review-remote/run-empty-init/receipt.json",
            &json!({"runId": "run-empty-init", "initialJobId": "", "jobId": "job-C", "effort": "pro", "conversationId": "conv-c", "updatedAtMs": reset + 75_000}).to_string(),
        );
        // COS P2 #16: runId before reset, but job.json `createdAt` is after reset → counted!
        d.write(
            ".ai-harness/work/pro-review-remote/20200101T000000-aaaaaaaa/receipt.json",
            &json!({"runId": "20200101T000000-aaaaaaaa", "jobId": "job-boundary", "effort": "pro", "conversationId": "conv-b", "updatedAtMs": reset + 90_000}).to_string(),
        );
        d.write(
            ".ai-harness/work/pro-review-remote/20200101T000000-aaaaaaaa/job.json",
            &json!({"id": "job-boundary", "createdAt": reset + 10_000, "model": "gpt-6-pro", "effort": "pro"}).to_string(),
        );
        // COS P2 #16: future sent_at (after clock-back) must be excluded.
        status(&d, "job-future", "gpt-6-pro", Some("conv-f"), now + 3_600_000);

        let mut c = counter(&d);
        assert_eq!(c.scan(now, None).unwrap().used, 3, "job-B/A alias + job-C + job-boundary (future excluded)");

        // COS P1 #7: fast-path transient corrupt update must NOT advance cached stamp and must retry cleanly.
        let rpath = d.path().join(".ai-harness/work/pro-review-remote/run-alias/receipt.json");
        let prev_pair = c.remote_seen.get(&rpath).map(|(p, _)| *p).expect("cached");
        d.write(".ai-harness/work/pro-review-remote/run-alias/receipt.json", "{\"broken\":");
        // Within DIR_SAFETY_SWEEP_MS so fast path runs.
        assert_eq!(c.scan(now + 1_000, None).unwrap().used, 3, "prior good entry kept during corrupt read");
        assert_eq!(c.remote_seen.get(&rpath).map(|(p, _)| *p), Some(prev_pair), "fast-path corrupt must not advance cached stamp");
    }
}
