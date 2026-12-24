//! Usage per account, and the rules that keep a switched account from showing old numbers.
//!
//! Rules:
//! - Every number is filed under the account it was read for. An answer that belongs to an
//!   account other than the current one is thrown away.
//! - When the account changes, the old numbers disappear at once ("확인 중") until the new
//!   account's numbers arrive.
//! - A reading with no account attached (Codex rollouts) is only accepted if it is newer than
//!   the last account change.
//! - Numbers saved before a restart come back as "cached", never as live.
//! - A window whose reset time has passed is not shown with its old percentage.

use crate::state::{AccountUsage, UsageSource, UsageWindow, Vendor};
use crate::text::{mask_email, short, short_hash};
use serde_json::{json, Value};
use std::collections::HashMap;

/// Live numbers older than this are shown as cached.
pub const LIVE_FOR_MS: i64 = 30 * 60_000;

#[derive(Debug, Clone, PartialEq)]
pub struct AccountId {
    pub key: String,
    pub label: String,
}

fn tier_label(t: &str) -> String {
    let l = t.to_lowercase();
    if l.contains("20x") {
        "Max 20x".into()
    } else if l.contains("5x") {
        "Max 5x".into()
    } else if l.contains("max") {
        "Max".into()
    } else if l.contains("pro") {
        "Pro".into()
    } else if l.contains("team") {
        "Team".into()
    } else if l.contains("enterprise") {
        "Enterprise".into()
    } else if l.contains("free") {
        "Free".into()
    } else {
        short(t, 12)
    }
}

/// The signed-in Claude account from `~/.claude.json` (`oauthAccount`).
pub fn claude_account(cfg: &Value) -> Option<AccountId> {
    let a = &cfg["oauthAccount"];
    let uuid = a["accountUuid"].as_str().filter(|s| !s.is_empty())?;
    let tier = ["organizationRateLimitTier", "userRateLimitTier", "seatTier", "billingType"]
        .iter()
        .find_map(|k| a[*k].as_str().filter(|s| !s.is_empty()))
        .map(tier_label);
    let who = a["displayName"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(|s| short(s, 14))
        .or_else(|| a["emailAddress"].as_str().map(mask_email));
    let label = [tier, who].into_iter().flatten().collect::<Vec<_>>().join(" · ");
    Some(AccountId { key: short_hash(uuid), label: if label.is_empty() { "Claude 계정".into() } else { label } })
}

fn percent_in(s: &str) -> Option<f32> {
    let pct = s.find('%')?;
    let digits: String = s[..pct].chars().rev().take_while(|c| c.is_ascii_digit() || *c == '.').collect::<String>().chars().rev().collect();
    digits.parse::<f32>().ok().map(|v| v.clamp(0.0, 100.0))
}

fn reset_in(s: &str) -> Option<String> {
    let i = s.to_lowercase().find("resets")?;
    let r = s[i + "resets".len()..].trim().trim_start_matches(':').trim();
    (!r.is_empty()).then(|| short(r, 32))
}

/// Parses `claude -p /usage` output:
/// `Current session: 62% used · resets 6am (Asia/Seoul)` and
/// `Current week (all models): 41% used · resets Aug 5, 6am (Asia/Seoul)`.
pub fn parse_claude_panel(text: &str) -> Vec<UsageWindow> {
    let mut session = Vec::new();
    let mut weekly = Vec::new();
    for line in text.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("Current session:") {
            if let Some(p) = percent_in(rest) {
                session.push(UsageWindow { label: "5시간".into(), used_percent: p, resets_at: None, reset_text: reset_in(rest), reached: p >= 100.0, observed_at: None });
            }
        } else if let Some(rest) = t.strip_prefix("Current week") {
            let name = rest.trim_start().strip_prefix('(').and_then(|r| r.split_once(')')).map(|(n, _)| n.trim().to_string());
            let after = rest.split_once(':').map(|(_, a)| a).unwrap_or(rest);
            if let Some(p) = percent_in(after) {
                let label = match &name {
                    Some(n) if !n.to_lowercase().contains("all") => format!("주간 · {}", short(n, 12)),
                    _ => "주간".into(),
                };
                weekly.push(UsageWindow { label, used_percent: p, resets_at: None, reset_text: reset_in(after), reached: p >= 100.0, observed_at: None });
            }
        }
    }
    weekly.sort_by_key(|w| w.label != "주간");
    session.into_iter().chain(weekly).collect()
}

/// `cachedUsageUtilization` in `~/.claude.json`: what Claude Code itself last fetched for its usage
/// display (`fetchedAtMs`), for the account in `accountUuid`. Free to read, and with sessions
/// starting all day often newer than what the slow `/usage` probe could bring (2026-10-29: the
/// probe timed out for an hour under load while this said 5시간 56% · 주간 51%). Only taken when
/// it belongs to the signed-in account. Returns (fetched at, windows).
pub fn parse_claude_cache(cfg: &Value) -> Option<(i64, Vec<UsageWindow>)> {
    let c = &cfg["cachedUsageUtilization"];
    let account = cfg["oauthAccount"]["accountUuid"].as_str().filter(|s| !s.is_empty())?;
    if c["accountUuid"].as_str() != Some(account) {
        return None;
    }
    let at = c["fetchedAtMs"].as_i64()?;
    let u = &c["utilization"];
    let win = |label: String, used: f64, resets: Option<&str>| UsageWindow {
        label,
        used_percent: used.clamp(0.0, 100.0) as f32,
        resets_at: resets.and_then(crate::time::parse_iso_ms),
        reset_text: None,
        reached: used >= 100.0,
        observed_at: None,
    };
    let mut session = Vec::new();
    let mut weekly = Vec::new();
    for l in u["limits"].as_array().into_iter().flatten() {
        let Some(p) = l["percent"].as_f64() else { continue };
        let resets = l["resets_at"].as_str();
        match l["kind"].as_str() {
            Some("session") => session.push(win("5시간".into(), p, resets)),
            Some("weekly_all") => weekly.push(win("주간".into(), p, resets)),
            Some("weekly_scoped") => {
                let scope = &l["scope"];
                let name = scope["model"]["display_name"].as_str().or(scope["surface"]["display_name"].as_str()).or(scope["surface"].as_str()).unwrap_or("모델");
                weekly.push(win(format!("주간 · {}", short(name, 12)), p, resets));
            }
            _ => {}
        }
    }
    if session.is_empty() && weekly.is_empty() {
        // Older shape: one object per window.
        for (key, label) in [("five_hour", "5시간"), ("seven_day", "주간"), ("seven_day_opus", "주간 · Opus"), ("seven_day_sonnet", "주간 · Sonnet")] {
            if let Some(p) = u[key]["utilization"].as_f64() {
                let w = win(label.into(), p, u[key]["resets_at"].as_str());
                if key == "five_hour" { session.push(w) } else { weekly.push(w) }
            }
        }
    }
    weekly.sort_by_key(|w| w.label != "주간");
    let ws: Vec<UsageWindow> = session.into_iter().chain(weekly).collect();
    (!ws.is_empty()).then_some((at, ws))
}

/// Codex `planType` → plan name. Since 2026-09-29 ChatGPT Pro has three tiers, Pro 100 / 200 /
/// 500; `promax` is the $500 one, `prolite` the $100 one.
pub fn plan_label(p: &str) -> String {
    match p.to_lowercase().as_str() {
        "pro" => "Pro 200".into(),
        "prolite" | "pro_lite" => "Pro 100".into(),
        "promax" | "pro_max" => "Pro 500".into(),
        "go" => "Go".into(),
        "plus" => "Plus".into(),
        "team" => "Team".into(),
        "business" => "Business".into(),
        "enterprise" => "Enterprise".into(),
        "free" => "Free".into(),
        other => short(other, 10),
    }
}

/// The raw `planType` in an `account/rateLimits/read` answer (`promax`, `plus`, …).
pub fn app_server_plan(result: &Value) -> Option<String> {
    let by_id = result.get("rateLimitsByLimitId").or_else(|| result.get("rate_limits_by_limit_id")).and_then(|v| v.as_object());
    let from_bucket = |b: &Value| b["planType"].as_str().or(b["plan_type"].as_str()).map(str::to_lowercase);
    by_id
        .and_then(|m| m.get("codex").and_then(from_bucket).or_else(|| m.values().find_map(from_bucket)))
        .or_else(|| result.get("rateLimits").or_else(|| result.get("rate_limits")).and_then(from_bucket))
        .filter(|p| !p.is_empty())
}

/// `account/rateLimits/read` from `codex app-server`: the account it answered for and its windows.
pub fn parse_app_server(result: &Value) -> (Option<AccountId>, Vec<UsageWindow>) {
    let by_id = result.get("rateLimitsByLimitId").or_else(|| result.get("rate_limits_by_limit_id")).and_then(|v| v.as_object());
    let mut windows = Vec::new();
    let mut plan = None;
    match by_id {
        Some(map) if !map.is_empty() => {
            // The general bucket first; model-specific buckets after, labelled by their name.
            let mut ids: Vec<&String> = map.keys().collect();
            ids.sort_by_key(|k| *k != "codex");
            for id in ids {
                let b = &map[id];
                plan = plan.or_else(|| b["planType"].as_str().map(str::to_string));
                let mut ws = crate::codex::bucket_windows(b, 0);
                if id != "codex" {
                    let name = b["limitName"].as_str().unwrap_or(id);
                    // Model buckets nobody touched only add noise.
                    ws.retain(|w| w.used_percent > 0.0);
                    for w in &mut ws {
                        w.label = format!("{} · {}", w.label, short(name.rsplit('-').next().unwrap_or(name), 10));
                    }
                }
                windows.extend(ws);
            }
        }
        _ => {
            let b = result.get("rateLimits").or_else(|| result.get("rate_limits")).cloned().unwrap_or(Value::Null);
            plan = b["planType"].as_str().map(str::to_string);
            windows = crate::codex::bucket_windows(&b, 0);
        }
    }
    let raw_id = result["accountId"].as_str().or(result["account_id"].as_str()).or(result["account"]["id"].as_str());
    let account = raw_id.filter(|s| !s.is_empty()).map(|id| {
        let key = short_hash(id);
        let label = format!("{} · 계정 {}", plan.as_deref().map(plan_label).unwrap_or_else(|| "Codex".into()), &key[..4]);
        AccountId { key, label }
    });
    (account, windows)
}

/// `agy -p /usage --output-format json` (the Antigravity CLI; no turn, no quota spent): groups of
/// models, each with a 5-hour and/or a weekly bucket giving `remaining_fraction` and `reset_time`.
/// The Gemini group is the main one and gets the plain labels 「5시간」「주간」; the others carry their
/// group (「주간 · Argon」). Untouched Claude·GPT buckets only add noise and are left out. A window
/// nobody has started resets "now + its length", a time that moves on every read: it is shown as
/// 「쓰기 전」 instead.
pub fn parse_agy_usage(v: &Value, observed_ms: i64) -> Result<Vec<UsageWindow>, String> {
    if v["status"].as_str() != Some("SUCCESS") {
        let why = ["error", "message", "status"].iter().find_map(|k| v[*k].as_str()).map(|s| short(s, 40));
        return Err(why.unwrap_or_else(|| "답이 비어 있음".into()));
    }
    let mut out = Vec::new();
    for g in v["command"]["data"]["groups"].as_array().into_iter().flatten() {
        let name = g["name"].as_str().unwrap_or("");
        let l = name.to_lowercase();
        let tag = if l.contains("argon") {
            Some("Argon".to_string())
        } else if l.contains("claude") || l.contains("gpt") {
            Some("Claude·GPT".to_string())
        } else if l.contains("gemini") {
            None
        } else {
            Some(short(name, 10))
        };
        for b in g["buckets"].as_array().into_iter().flatten() {
            let Some(left) = b["remaining_fraction"].as_f64() else { continue };
            let (kind, length_ms) = match b["window"].as_str() {
                Some("5h") => ("5시간".to_string(), 5 * 3_600_000),
                Some("weekly") => ("주간".to_string(), 7 * 86_400_000),
                _ => (short(b["name"].as_str().unwrap_or("한도"), 10), 0),
            };
            let used = ((1.0 - left) * 100.0).clamp(0.0, 100.0) as f32;
            if tag.as_deref() == Some("Claude·GPT") && used < 0.5 {
                continue;
            }
            let reset = b["reset_time"].as_str().and_then(crate::time::parse_iso_ms);
            let unstarted = left >= 1.0 && length_ms > 0 && reset.is_some_and(|r| (r - observed_ms - length_ms).abs() < 3 * 60_000);
            out.push(UsageWindow {
                label: match &tag {
                    Some(t) => format!("{kind} · {t}"),
                    None => kind,
                },
                used_percent: used,
                resets_at: if unstarted { None } else { reset },
                reset_text: unstarted.then(|| "쓰기 전".into()),
                reached: left <= 0.0,
                observed_at: None,
            });
        }
    }
    if out.is_empty() {
        return Err("한도 정보가 없어요".into());
    }
    // Main group first (5시간, 주간), then the tagged ones.
    out.sort_by_key(|w| (w.label.contains(" · "), !w.label.starts_with("5시간")));
    Ok(out)
}

#[derive(Debug, Clone)]
struct Entry {
    key: Option<String>,
    label: String,
    windows: Vec<UsageWindow>,
    source: UsageSource,
    observed_at: i64,
    switched_at: Option<i64>,
    note: Option<String>,
}

impl Entry {
    fn empty(label: &str) -> Self {
        Entry { key: None, label: label.into(), windows: Vec::new(), source: UsageSource::Checking, observed_at: 0, switched_at: None, note: None }
    }
}

pub struct UsageBook {
    entries: HashMap<Vendor, Entry>,
    pub dirty: bool,
}

const ORDER: [Vendor; 3] = [Vendor::Claude, Vendor::Openai, Vendor::Google];

fn vendor_name(v: Vendor) -> &'static str {
    match v {
        Vendor::Claude => "claude",
        Vendor::Openai => "openai",
        Vendor::Google => "google",
    }
}

impl Default for UsageBook {
    fn default() -> Self {
        Self::new()
    }
}

impl UsageBook {
    pub fn new() -> Self {
        let mut entries = HashMap::new();
        entries.insert(Vendor::Claude, Entry::empty("Claude"));
        entries.insert(Vendor::Openai, Entry::empty("OpenAI"));
        entries.insert(Vendor::Google, Entry::empty("Gemini · 안티그래비티·웹"));
        Self { entries, dirty: false }
    }

    fn e(&mut self, v: Vendor) -> &mut Entry {
        self.entries.get_mut(&v).expect("all vendors exist")
    }

    pub fn account_key(&self, v: Vendor) -> Option<String> {
        self.entries[&v].key.clone()
    }

    /// Records the current account. Returns true when it differs from the one before.
    pub fn set_account(&mut self, v: Vendor, id: &AccountId, now: i64) -> bool {
        let e = self.e(v);
        let switched = matches!(&e.key, Some(k) if *k != id.key);
        e.label = id.label.clone();
        if switched {
            e.windows.clear();
            e.source = UsageSource::Checking;
            e.observed_at = 0;
            e.switched_at = Some(now);
            e.note = Some("계정 바뀜 · 새 계정 사용량 확인 중".into());
        }
        if e.key.as_deref() != Some(&id.key) {
            e.key = Some(id.key.clone());
            self.dirty = true;
        }
        switched
    }

    /// Names the account behind numbers read before Relay could tell whose they were (a cache
    /// written by a build that had no account for this vendor). Nothing is cleared: the next read
    /// replaces them, and until then they keep their 「지난 값」 note.
    pub fn rekey(&mut self, v: Vendor, id: &AccountId) {
        let e = self.e(v);
        e.key = Some(id.key.clone());
        e.label = id.label.clone();
        self.dirty = true;
    }

    /// Takes some windows off the screen (another account's part of a shared column).
    pub fn drop_windows(&mut self, v: Vendor, gone: impl Fn(&UsageWindow) -> bool) {
        let e = self.e(v);
        let before = e.windows.len();
        e.windows.retain(|w| !gone(w));
        if e.windows.len() != before {
            if e.windows.is_empty() {
                e.observed_at = 0;
            }
            self.dirty = true;
        }
    }

    /// Offers a reading. `key` is the account it was read for, when known.
    pub fn offer(&mut self, v: Vendor, key: Option<&str>, windows: Vec<UsageWindow>, observed_at: i64) -> bool {
        if windows.is_empty() {
            return false;
        }
        let e = self.e(v);
        match (key, e.key.as_deref()) {
            (Some(k), Some(cur)) if k != cur => return false,
            (None, _) if e.switched_at.is_some_and(|s| observed_at <= s) => return false,
            _ => {}
        }
        if observed_at < e.observed_at {
            return false;
        }
        if e.key.is_none() {
            e.key = key.map(str::to_string);
        }
        e.windows = windows;
        e.observed_at = observed_at;
        e.source = UsageSource::Live;
        e.note = None;
        self.dirty = true;
        true
    }

    /// Wall clock moved backwards: clamp future timestamps so fresh probes are not rejected.
    pub fn on_clock_back(&mut self, now: i64) {
        for e in self.entries.values_mut() {
            if e.observed_at > now {
                e.observed_at = now;
                self.dirty = true;
            }
            if let Some(s) = e.switched_at {
                if s > now {
                    e.switched_at = Some(now);
                }
            }
        }
    }

    /// Something suggests the account may have changed: hide the numbers until a fresh read.
    pub fn invalidate(&mut self, v: Vendor, now: i64, note: &str) {
        let e = self.e(v);
        e.windows.clear();
        e.source = UsageSource::Checking;
        e.observed_at = 0;
        e.switched_at = Some(now);
        e.note = Some(note.into());
        self.dirty = true;
    }

    pub fn set_note(&mut self, v: Vendor, note: Option<String>) {
        self.e(v).note = note;
    }

    pub fn set_label(&mut self, v: Vendor, label: &str) {
        self.e(v).label = label.into();
    }

    pub fn mark_unavailable(&mut self, v: Vendor, note: &str) {
        let e = self.e(v);
        if e.windows.is_empty() {
            e.source = UsageSource::Unavailable;
        }
        e.note = Some(note.into());
    }

    pub fn has_numbers(&self, v: Vendor) -> bool {
        !self.entries[&v].windows.is_empty()
    }

    pub fn windows(&self, v: Vendor) -> &[UsageWindow] {
        &self.entries[&v].windows
    }

    /// When the numbers on screen were read (0 when there are none since the last switch).
    pub fn observed_at(&self, v: Vendor) -> i64 {
        self.entries[&v].observed_at
    }

    pub fn note(&self, v: Vendor) -> Option<&str> {
        self.entries[&v].note.as_deref()
    }

    pub fn snapshot(&self, now: i64) -> Vec<AccountUsage> {
        ORDER
            .iter()
            .map(|v| {
                let e = &self.entries[v];
                let windows = e
                    .windows
                    .iter()
                    .map(|w| match w.resets_at {
                        // Web Gemini is read only when used, so nobody is about to bring its new value.
                        Some(r) if r <= now => UsageWindow {
                            used_percent: 0.0,
                            resets_at: None,
                            reset_text: Some(if w.label.starts_with("웹") { "초기화 지남 · 쓸 때 갱신" } else { "초기화 지남 · 새 값 기다리는 중" }.into()),
                            reached: false,
                            ..w.clone()
                        },
                        _ => w.clone(),
                    })
                    .collect();
                let source = if e.source == UsageSource::Live && now - e.observed_at > LIVE_FOR_MS { UsageSource::Cached } else { e.source };
                AccountUsage {
                    vendor: *v,
                    account_key: e.key.clone().unwrap_or_default(),
                    account_label: e.label.clone(),
                    windows,
                    source,
                    observed_at: e.observed_at,
                    switched_at: e.switched_at,
                    note: e.note.clone(),
                }
            })
            .collect()
    }

    pub fn to_cache(&self) -> Value {
        let mut vendors = serde_json::Map::new();
        for v in ORDER {
            let e = &self.entries[&v];
            if e.windows.is_empty() || e.key.is_none() {
                continue;
            }
            vendors.insert(
                vendor_name(v).into(),
                json!({
                    "key": e.key,
                    "label": e.label,
                    "observed_at": e.observed_at,
                    "windows": e.windows.iter().map(|w| json!({"label": w.label, "used": w.used_percent, "resets_at": w.resets_at, "reset_text": w.reset_text, "reached": w.reached, "observed_at": w.observed_at})).collect::<Vec<_>>(),
                }),
            );
        }
        json!({"version": 1, "vendors": vendors})
    }

    /// Restores saved numbers as cached. A damaged or unknown cache is ignored.
    pub fn load_cache(&mut self, v: &Value) {
        if v["version"] != 1 {
            return;
        }
        for vendor in ORDER {
            let c = &v["vendors"][vendor_name(vendor)];
            let (Some(key), Some(observed)) = (c["key"].as_str(), c["observed_at"].as_i64()) else { continue };
            let windows: Vec<UsageWindow> = c["windows"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|w| {
                            Some(UsageWindow {
                                label: w["label"].as_str()?.to_string(),
                                used_percent: w["used"].as_f64()? as f32,
                                resets_at: w["resets_at"].as_i64(),
                                reset_text: w["reset_text"].as_str().map(str::to_string),
                                reached: w["reached"].as_bool().unwrap_or(false),
                                observed_at: w["observed_at"].as_i64(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            if windows.is_empty() {
                continue;
            }
            let e = self.e(vendor);
            e.key = Some(key.to_string());
            e.label = c["label"].as_str().unwrap_or(&e.label).to_string();
            e.windows = windows;
            e.observed_at = observed;
            e.source = UsageSource::Cached;
            e.note = Some("지난번 값 · 새 값 확인 중".into());
        }
    }
}

/// Tokens in the last 24 hours as a short number: 1234567 → "1.2M".
pub fn fmt_tokens(n: u64) -> String {
    match n {
        n if n >= 1_000_000 => format!("{:.1}M", n as f64 / 1e6),
        n if n >= 1_000 => format!("{:.1}K", n as f64 / 1e3),
        n => n.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(label: &str, used: f32) -> UsageWindow {
        UsageWindow { label: label.into(), used_percent: used, resets_at: None, reset_text: None, reached: false, observed_at: None }
    }
    fn id(k: &str) -> AccountId {
        AccountId { key: k.into(), label: format!("계정 {k}") }
    }

    #[test]
    fn switch_clears_old_numbers_and_rejects_old_answers() {
        let mut b = UsageBook::new();
        b.set_account(Vendor::Openai, &id("a"), 1_000);
        assert!(b.offer(Vendor::Openai, Some("a"), vec![w("주간", 88.0)], 1_000));
        assert!(b.set_account(Vendor::Openai, &id("b"), 2_000));
        let s = b.snapshot(2_000);
        assert!(s[1].windows.is_empty());
        assert_eq!(s[1].source, UsageSource::Checking);
        assert_eq!(s[1].switched_at, Some(2_000));
        // A probe that started under account a finishes late: thrown away.
        assert!(!b.offer(Vendor::Openai, Some("a"), vec![w("주간", 88.0)], 2_500));
        // A rollout reading from before the switch: thrown away. After: accepted.
        assert!(!b.offer(Vendor::Openai, None, vec![w("주간", 88.0)], 1_500));
        assert!(b.offer(Vendor::Openai, None, vec![w("주간", 20.0)], 3_000));
        assert_eq!(b.snapshot(3_000)[1].windows[0].used_percent, 20.0);
    }

    #[test]
    fn same_account_is_not_a_switch() {
        let mut b = UsageBook::new();
        assert!(!b.set_account(Vendor::Claude, &id("a"), 1));
        assert!(!b.set_account(Vendor::Claude, &id("a"), 2));
    }

    #[test]
    fn older_reading_never_replaces_newer() {
        let mut b = UsageBook::new();
        assert!(b.offer(Vendor::Claude, Some("a"), vec![w("5시간", 50.0)], 2_000));
        assert!(!b.offer(Vendor::Claude, Some("a"), vec![w("5시간", 10.0)], 1_000));
    }

    #[test]
    fn passed_reset_is_not_shown_with_old_percent_and_live_goes_stale() {
        let mut b = UsageBook::new();
        let mut win = w("5시간", 99.0);
        win.resets_at = Some(5_000);
        b.offer(Vendor::Claude, Some("a"), vec![win], 1_000);
        let s = b.snapshot(6_000);
        assert_eq!(s[0].windows[0].used_percent, 0.0);
        assert_eq!(b.snapshot(1_000 + LIVE_FOR_MS + 1)[0].source, UsageSource::Cached);
    }

    #[test]
    fn cache_round_trip_comes_back_as_cached_and_bad_cache_is_ignored() {
        let mut b = UsageBook::new();
        b.set_account(Vendor::Claude, &id("a"), 1);
        b.offer(Vendor::Claude, Some("a"), vec![w("주간", 41.0)], 1_000);
        let saved = b.to_cache();
        let mut c = UsageBook::new();
        c.load_cache(&saved);
        let s = c.snapshot(1_000);
        assert_eq!(s[0].source, UsageSource::Cached);
        assert_eq!(s[0].windows[0].used_percent, 41.0);
        // The account changed while Relay was off: the cached numbers go away on first read.
        assert!(c.set_account(Vendor::Claude, &id("b"), 5_000));
        assert!(c.snapshot(5_000)[0].windows.is_empty());
        let mut d = UsageBook::new();
        d.load_cache(&json!({"version": 99}));
        d.load_cache(&json!("garbage"));
        assert!(d.snapshot(0)[0].windows.is_empty());
    }

    #[test]
    fn claude_panel_parsing() {
        let text = "Current session: 62% used · resets 6am (Asia/Seoul)\nCurrent week (all models): 41% used · resets Aug 5, 6am (Asia/Seoul)\nCurrent week (Fable): 12% used\nsomething else";
        let ws = parse_claude_panel(text);
        assert_eq!(ws.len(), 3);
        assert_eq!(ws[0].label, "5시간");
        assert_eq!(ws[0].used_percent, 62.0);
        assert_eq!(ws[0].reset_text.as_deref(), Some("6am (Asia/Seoul)"));
        assert_eq!(ws[1].label, "주간");
        assert_eq!(ws[2].label, "주간 · Fable");
        assert!(parse_claude_panel("Please log in").is_empty());
    }

    #[test]
    fn claude_account_label_and_key() {
        let cfg = json!({"oauthAccount": {"accountUuid": "u-1", "organizationRateLimitTier": "default_claude_max_20x", "displayName": "혜지", "emailAddress": "a@b.c"}});
        let a = claude_account(&cfg).unwrap();
        assert_eq!(a.label, "Max 20x · 혜지");
        assert_eq!(a.key, short_hash("u-1"));
        assert!(claude_account(&json!({})).is_none());
    }

    #[test]
    fn app_server_read_parsing() {
        let r = json!({
            "accountId": "acct-123",
            "rateLimitsByLimitId": {
                "codex": {"limitId": "codex", "planType": "pro", "primary": {"usedPercent": 98.0, "windowDurationMins": 10080, "resetsAt": 1_789_805_566}},
                "codex_bengalfox": {"limitName": "GPT-5.3-Codex-Spark", "primary": {"usedPercent": 0.0, "windowDurationMins": 300}}
            }
        });
        let (acct, ws) = parse_app_server(&r);
        let acct = acct.unwrap();
        assert!(acct.label.starts_with("Pro 200 · 계정 "));
        assert_eq!(app_server_plan(&r).as_deref(), Some("pro"));
        assert_eq!(ws.len(), 1, "untouched model bucket dropped");
        assert_eq!(ws[0].label, "주간");
        let (none, ws2) = parse_app_server(&json!({"rateLimits": {"primary": {"used_percent": 5.0, "window_minutes": 300}}}));
        assert!(none.is_none());
        assert_eq!(ws2[0].label, "5시간");
    }

    /// `agy -p /usage --output-format json`, 2026-10-28 22:34 KST (response text left out).
    fn agy_answer() -> Value {
        json!({"conversation_id": "", "status": "SUCCESS", "command": {"name": "usage", "data": {"groups": [
            {"name": "Gemini Models", "buckets": [
                {"id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 1, "reset_time": "2026-11-04T13:34:27Z"},
                {"id": "gemini-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 1, "reset_time": "2026-10-28T18:34:27Z"}]},
            {"name": "Claude and GPT models", "buckets": [
                {"id": "3p-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 1, "reset_time": "2026-11-04T13:34:27Z"},
                {"id": "3p-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 1, "reset_time": "2026-10-28T18:34:27Z"}]},
            {"name": "Gemini 4 Argon", "buckets": [
                {"id": "gemini-argon-wtu-weekly", "name": "Gemini 4 Argon Weekly Limit", "window": "weekly", "remaining_fraction": 1, "reset_time": "2026-11-04T09:35:52Z"}]}
        ]}}})
    }

    #[test]
    fn agy_usage_parsing() {
        let at = crate::time::parse_iso_ms("2026-10-28T13:34:27Z").unwrap();
        let ws = parse_agy_usage(&agy_answer(), at).unwrap();
        let labels: Vec<&str> = ws.iter().map(|w| w.label.as_str()).collect();
        assert_eq!(labels, ["5시간", "주간", "주간 · Argon"], "untouched Claude·GPT left out, main group first");
        // Nobody started these: their reset is just "now + length".
        assert_eq!((ws[0].resets_at, ws[0].reset_text.as_deref()), (None, Some("쓰기 전")));
        assert_eq!(ws[1].reset_text.as_deref(), Some("쓰기 전"));
        // Argon's week started earlier: a real reset time even at 100% left.
        assert_eq!(ws[2].resets_at, crate::time::parse_iso_ms("2026-11-04T09:35:52Z"));
        assert_eq!(ws[2].used_percent, 0.0);

        let mut used = agy_answer();
        used["command"]["data"]["groups"][0]["buckets"][1]["remaining_fraction"] = json!(0.25);
        used["command"]["data"]["groups"][0]["buckets"][1]["reset_time"] = json!("2026-10-28T16:00:00Z");
        used["command"]["data"]["groups"][1]["buckets"][0]["remaining_fraction"] = json!(0.0);
        let ws = parse_agy_usage(&used, at).unwrap();
        let five = ws.iter().find(|w| w.label == "5시간").unwrap();
        assert_eq!((five.used_percent, five.resets_at), (75.0, crate::time::parse_iso_ms("2026-10-28T16:00:00Z")));
        let spent = ws.iter().find(|w| w.label == "주간 · Claude·GPT").expect("a used Claude·GPT bucket shows");
        assert!(spent.reached);

        assert!(parse_agy_usage(&json!({"status": "ERROR", "error": "not signed in"}), at).unwrap_err().contains("not signed in"));
        assert!(parse_agy_usage(&json!({"status": "SUCCESS", "command": {"data": {"groups": []}}}), at).is_err());
    }

    #[test]
    fn claude_cache_is_read_for_the_signed_in_account_only() {
        let cfg = json!({
            "oauthAccount": {"accountUuid": "u-1"},
            "cachedUsageUtilization": {"fetchedAtMs": 1_793_201_066_996_i64, "accountUuid": "u-1", "utilization": {
                "five_hour": {"utilization": 56, "resets_at": "2026-10-28T17:19:59.799797+00:00"},
                "seven_day": {"utilization": 51, "resets_at": "2026-11-03T20:59:59.799823+00:00"},
                "limits": [
                    {"kind": "session", "group": "session", "percent": 56, "resets_at": "2026-10-28T17:19:59.799797+00:00", "scope": null},
                    {"kind": "weekly_all", "group": "weekly", "percent": 51, "resets_at": "2026-11-03T20:59:59.799823+00:00", "scope": null},
                    {"kind": "weekly_scoped", "group": "weekly", "percent": 1, "resets_at": "2026-11-03T20:59:59.799995+00:00", "scope": {"model": {"id": null, "display_name": "Fable"}, "surface": null}}
                ]}}
        });
        let (at, ws) = parse_claude_cache(&cfg).unwrap();
        assert_eq!(at, 1_793_201_066_996);
        let got: Vec<(&str, f32)> = ws.iter().map(|w| (w.label.as_str(), w.used_percent)).collect();
        assert_eq!(got, [("5시간", 56.0), ("주간", 51.0), ("주간 · Fable", 1.0)], "same labels as the /usage probe");
        assert_eq!(ws[0].resets_at, crate::time::parse_iso_ms("2026-10-28T17:19:59.799797+00:00"));
        // Another account's cache after a switch: not ours.
        let mut other = cfg.clone();
        other["oauthAccount"]["accountUuid"] = json!("u-2");
        assert!(parse_claude_cache(&other).is_none());
        // Older shape without `limits`.
        let mut old = cfg.clone();
        old["cachedUsageUtilization"]["utilization"]["limits"] = json!(null);
        assert_eq!(parse_claude_cache(&old).unwrap().1.len(), 2);
    }

    #[test]
    fn tokens_format() {
        assert_eq!(fmt_tokens(1_234_567), "1.2M");
        assert_eq!(fmt_tokens(12_300), "12.3K");
        assert_eq!(fmt_tokens(12), "12");
    }
}
