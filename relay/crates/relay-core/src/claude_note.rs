//! Claude usage per model, written down by a session (2026-11-12).
//!
//! The weekly per-model window (「주간 · Fable」) is on no disk on this PC: only the desktop app's
//! usage card has it. A session writes what the card said to
//! `~/.ai-harness/state/relay/claude-model-usage.json` (writer: `claude-usage-note.exe`), shape
//! `{"schema": 1, "observed_at": <ms>, "windows": [{"label", "used_percent", "resets_at"}]}`.
//! `plan` and `source` are in the file too but not used here.
//!
//! Read like `pro-window.json` in `pro.rs`: re-parsed only when its size or time changes; missing
//! means nothing; half-written keeps the last good reading and is read again next round. Anything
//! that is not schema 1 counts as nothing, so Relay behaves as if the file were not there.
//! Which reading wins on screen (only one newer than the rest) is the engine's call.

use crate::files::{self, JsonRead, Stamp};
use crate::state::UsageWindow;
use crate::time::parse_iso_ms;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// A note reading older than this is labelled as an old value.
pub const NOTE_STALE_MS: i64 = 2 * 3_600_000;

/// (observed at, windows).
pub type NoteReading = (i64, Vec<UsageWindow>);

/// (observed at, windows) from a schema-1 note; `None` for anything else or no usable window.
/// Labels are kept as written (「5시간」「주간」「주간 · <모델>」) and ordered like the other Claude
/// sources: 5시간, then 주간, then the per-model weeks.
pub fn parse_note(v: &Value) -> Option<NoteReading> {
    if v["schema"].as_i64() != Some(1) {
        return None;
    }
    let at = v["observed_at"].as_i64().filter(|&t| t > 0)?;
    let mut ws: Vec<UsageWindow> = v["windows"]
        .as_array()?
        .iter()
        .filter_map(|w| {
            let label = w["label"].as_str()?.trim();
            let used = w["used_percent"].as_f64()?.clamp(0.0, 100.0);
            (!label.is_empty()).then(|| UsageWindow {
                label: label.to_string(),
                used_percent: used as f32,
                resets_at: w["resets_at"].as_str().and_then(parse_iso_ms),
                reset_text: None,
                reached: used >= 100.0,
                observed_at: None,
            })
        })
        .collect();
    ws.sort_by_key(|w| (w.label != "5시간", w.label != "주간"));
    (!ws.is_empty()).then_some((at, ws))
}

pub struct ClaudeNoteReader {
    path: PathBuf,
    /// (stamp it was read at, what it said).
    last: Option<(Option<Stamp>, Option<NoteReading>)>,
}

impl ClaudeNoteReader {
    pub fn new(harness_root: &Path) -> Self {
        let path = harness_root.join("state").join("relay").join("claude-model-usage.json");
        ClaudeNoteReader { path, last: None }
    }

    pub fn read(&mut self) -> Option<NoteReading> {
        let st = files::stamp(&self.path);
        if let Some((prev, note)) = &self.last {
            if *prev == st {
                return note.clone();
            }
        }
        match files::read_json(&self.path) {
            JsonRead::Ok(v) => self.last = Some((st, parse_note(&v))),
            // Half-written: not remembered, so it is read again next round.
            JsonRead::Corrupt => return self.last.as_ref().and_then(|(_, n)| n.clone()),
            JsonRead::Missing => self.last = Some((None, None)),
        }
        self.last.as_ref().and_then(|(_, n)| n.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::testdir::TempDir;
    use serde_json::json;

    const REL: &str = ".ai-harness/state/relay/claude-model-usage.json";

    fn note(at: i64) -> Value {
        json!({"schema": 1, "plan": "Ultra", "observed_at": at, "source": "claude-code-desktop get_usage", "windows": [
            {"label": "주간 · Fable", "used_percent": 100, "resets_at": "2026-11-17T20:59:59.557Z"},
            {"label": "주간", "used_percent": 87, "resets_at": "2026-11-17T20:59:59.557Z"}
        ]})
    }

    #[test]
    fn parses_a_schema_one_note() {
        let (at, ws) = parse_note(&note(1_794_482_993_290)).expect("schema 1");
        assert_eq!(at, 1_794_482_993_290);
        let got: Vec<(&str, f32, bool)> = ws.iter().map(|w| (w.label.as_str(), w.used_percent, w.reached)).collect();
        assert_eq!(got, [("주간", 87.0, false), ("주간 · Fable", 100.0, true)], "주간 first, reached at 100");
        assert_eq!(ws[0].resets_at, parse_iso_ms("2026-11-17T20:59:59.557Z"));
    }

    #[test]
    fn clamps_and_drops_what_it_cannot_use() {
        let v = json!({"schema": 1, "observed_at": 5, "windows": [
            {"label": "주간 · Fable", "used_percent": 130},
            {"label": "주간", "used_percent": -4, "resets_at": "not a time"},
            {"label": "5시간", "used_percent": 12},
            {"label": "  ", "used_percent": 50},
            {"used_percent": 50},
            {"label": "주간 · Opus", "used_percent": "lots"}
        ]});
        let (_, ws) = parse_note(&v).expect("usable windows");
        let got: Vec<(&str, f32, bool, Option<i64>)> = ws.iter().map(|w| (w.label.as_str(), w.used_percent, w.reached, w.resets_at)).collect();
        assert_eq!(got, [("5시간", 12.0, false, None), ("주간", 0.0, false, None), ("주간 · Fable", 100.0, true, None)]);
    }

    #[test]
    fn anything_but_schema_one_is_nothing() {
        let mut v = note(5);
        v["schema"] = json!(2);
        assert_eq!(parse_note(&v), None);
        assert_eq!(parse_note(&json!({"observed_at": 5, "windows": []})), None);
        assert_eq!(parse_note(&json!({"schema": 1, "observed_at": 5, "windows": []})), None, "no windows");
        assert_eq!(parse_note(&json!({"schema": 1, "windows": note(5)["windows"]})), None, "no time");
        assert_eq!(parse_note(&json!({"schema": 1, "observed_at": "1794482993290", "windows": note(5)["windows"]})), None, "time must be a number");
        assert_eq!(parse_note(&json!("garbage")), None);
    }

    #[test]
    fn reader_follows_the_file_like_the_pro_window() {
        let d = TempDir::new("claude-note");
        let mut r = ClaudeNoteReader::new(&d.path().join(".ai-harness"));
        assert_eq!(r.read(), None, "no file");
        d.write(REL, &note(1_000).to_string());
        assert_eq!(r.read().map(|n| n.0), Some(1_000));
        // Half-written while the writer replaces it: the last good reading stays.
        d.write(REL, "{\"schema\": 1, \"observed_at\": 2000, \"wind");
        assert_eq!(r.read().map(|n| n.0), Some(1_000));
        // (A longer time, so the file's size changes even within one clock tick.)
        d.write(REL, &note(20_000).to_string());
        assert_eq!(r.read().map(|n| n.0), Some(20_000));
        std::fs::remove_file(d.path().join(REL)).expect("remove note");
        assert_eq!(r.read(), None, "file gone");
        // Corrupt from the start: nothing.
        let d2 = TempDir::new("claude-note-bad");
        d2.write(REL, "{not json");
        assert_eq!(ClaudeNoteReader::new(&d2.path().join(".ai-harness")).read(), None);
    }
}
