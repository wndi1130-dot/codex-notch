//! Time helpers. Every time in the core is epoch milliseconds.

use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn system_time_ms(t: SystemTime) -> i64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Windows FILETIME (100 ns ticks since 1601-01-01 UTC) to epoch ms.
pub fn filetime_to_ms(ticks: u64) -> i64 {
    (ticks / 10_000) as i64 - 11_644_473_600_000
}

/// A number that may be epoch seconds or epoch milliseconds.
pub fn epoch_to_ms(v: f64) -> Option<i64> {
    if !v.is_finite() || v <= 0.0 {
        return None;
    }
    Some(if v < 1.0e12 { (v * 1000.0) as i64 } else { v as i64 })
}

/// Days since 1970-01-01 for a proleptic Gregorian date (H. Hinnant's algorithm).
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Parses `2026-10-24T13:35:15.568873+09:00`, `...Z` or a zone-less stamp (read as UTC).
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || !(b[10] == b'T' || b[10] == b' ') {
        return None;
    }
    let num = |from: usize, to: usize| -> Option<i64> { s.get(from..to)?.parse::<i64>().ok() };
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (h, mi, se) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || se > 60 {
        return None;
    }
    let mut i = 19;
    let mut frac_ms = 0i64;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        let mut ms: String = s[start..i].chars().take(3).collect();
        while ms.len() < 3 {
            ms.push('0');
        }
        frac_ms = ms.parse().ok()?;
    }
    let offset_min: i64 = if i >= b.len() || b[i] == b'Z' || b[i] == b'z' {
        0
    } else if b[i] == b'+' || b[i] == b'-' {
        let sign = if b[i] == b'-' { -1 } else { 1 };
        let oh = num(i + 1, i + 3)?;
        let om = if s.get(i + 3..i + 4) == Some(":") { num(i + 4, i + 6)? } else { num(i + 3, i + 5).unwrap_or(0) };
        sign * (oh * 60 + om)
    } else {
        return None;
    };
    let days = days_from_civil(y, mo as u32, d as u32);
    Some(((days * 86_400 + h * 3600 + mi * 60 + se) - offset_min * 60) * 1000 + frac_ms)
}

/// Formats UTC epoch milliseconds as `YYYY-MM-DD HH:MM:SS` for lexicographic SQLite `datetime` comparison.
pub fn format_utc_sql(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let z = secs.div_euclid(86_400) + 719_468;
    let rem = secs.rem_euclid(86_400);
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// Parses a compact KST run-id stamp prefix (`20261203T212233-2a0a2dfb`) into UTC epoch ms.
pub fn parse_kst_run_id_ms(run_id: &str) -> Option<i64> {
    let b = run_id.as_bytes();
    if b.len() < 15 || b[8] != b'T' {
        return None;
    }
    let num = |from: usize, to: usize| -> Option<i64> { run_id.get(from..to)?.parse::<i64>().ok() };
    let (y, mo, d) = (num(0, 4)?, num(4, 6)?, num(6, 8)?);
    let (h, mi, se) = (num(9, 11)?, num(11, 13)?, num(13, 15)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || se > 60 {
        return None;
    }
    let days = days_from_civil(y, mo as u32, d as u32);
    // KST is UTC+09:00.
    Some(((days * 86_400 + h * 3600 + mi * 60 + se) - 9 * 3600) * 1000)
}

/// A clock that never runs backwards, for timers and the time shown on screen. It moves by
/// how far the wall clock moved forward, so a clock set back an hour neither runs it backwards
/// nor stops it for that hour (a stopped clock would freeze every "every N seconds" timer).
#[derive(Debug, Default)]
pub struct SteadyClock {
    last: i64,
    last_wall: Option<i64>,
}

impl SteadyClock {
    pub fn observe(&mut self, wall_ms: i64) -> i64 {
        match self.last_wall {
            None => self.last = wall_ms,
            Some(prev) if wall_ms > prev => self.last += wall_ms - prev,
            _ => {}
        }
        self.last_wall = Some(wall_ms);
        self.last
    }
}

/// UTC ISO stamps for tests that need records written "a moment ago".
#[cfg(test)]
pub mod tests_support {
    pub fn iso(ms: i64) -> String {
        let secs = ms.div_euclid(1000);
        let z = secs.div_euclid(86_400) + 719_468;
        let rem = secs.rem_euclid(86_400);
        let era = z.div_euclid(146_097);
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = if mp < 10 { mp + 3 } else { mp - 9 };
        let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
        format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3600, rem % 3600 / 60, rem % 60, ms.rem_euclid(1000))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_iso_round_trips() {
        let ms = 1_800_000_123_456;
        assert_eq!(parse_iso_ms(&tests_support::iso(ms)), Some(ms));
    }

    #[test]
    fn format_utc_sql_and_kst_run_id() {
        let ms = parse_iso_ms("2026-12-03T12:22:33Z").unwrap();
        assert_eq!(format_utc_sql(ms), "2026-12-03 12:22:33");
        assert_eq!(parse_kst_run_id_ms("20261203T212233-2a0a2dfb"), Some(ms));
        assert_eq!(parse_kst_run_id_ms("not-a-run-id"), None);
    }

    #[test]
    fn iso_parses_utc_offset_and_fraction() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_ms("2000-01-01T00:00:00Z"), Some(946_684_800_000));
        assert_eq!(parse_iso_ms("2000-01-01T09:00:00+09:00"), Some(946_684_800_000));
        assert_eq!(parse_iso_ms("2000-01-01T00:00:00.5Z"), Some(946_684_800_500));
        assert_eq!(parse_iso_ms("2000-01-01T00:00:00.1234567-01:30"), Some(946_684_800_123 + 90 * 60_000));
        assert_eq!(parse_iso_ms("2000-01-01 00:00:00"), Some(946_684_800_000));
    }

    #[test]
    fn iso_rejects_garbage() {
        assert_eq!(parse_iso_ms(""), None);
        assert_eq!(parse_iso_ms("yesterday"), None);
        assert_eq!(parse_iso_ms("2026-13-01T00:00:00Z"), None);
        assert_eq!(parse_iso_ms("2026-10-24T25:00:00Z"), None);
    }

    #[test]
    fn filetime_and_epoch_units() {
        assert_eq!(filetime_to_ms(116_444_736_000_000_000), 0);
        assert_eq!(epoch_to_ms(1_700_000_000.0), Some(1_700_000_000_000));
        assert_eq!(epoch_to_ms(1_700_000_000_000.0), Some(1_700_000_000_000));
        assert_eq!(epoch_to_ms(-5.0), None);
    }

    #[test]
    fn steady_clock_never_goes_back() {
        let mut c = SteadyClock::default();
        assert_eq!(c.observe(1_000), 1_000);
        assert_eq!(c.observe(500), 1_000);
        // Set back by 500 ms, then 1.5 s pass: it keeps counting instead of waiting for 1_000.
        assert_eq!(c.observe(2_000), 2_500);
    }
}
