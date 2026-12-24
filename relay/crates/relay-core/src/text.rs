//! Small text helpers: labels people recognize, and the quota wording vendors use.

/// Cuts to `max` characters (not bytes) and marks the cut.
pub fn short(s: &str, max: usize) -> String {
    let s = s.trim();
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// `402`, `429` as a status code, not as part of a longer number.
fn has_code(text: &str, code: &str) -> bool {
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(pos) = text[from..].find(code) {
        let at = from + pos;
        let before = at.checked_sub(1).map(|i| bytes[i].is_ascii_digit()).unwrap_or(false);
        let after = bytes.get(at + code.len()).map(|c| c.is_ascii_digit()).unwrap_or(false);
        if !before && !after {
            return true;
        }
        from = at + code.len();
    }
    false
}

/// True when a log or error text says a limit or a balance ran out.
pub fn looks_like_quota(text: &str) -> bool {
    let t = text.to_lowercase();
    const WORDS: &[&str] = &[
        "usage limit",
        "rate limit",
        "rate_limit",
        "ratelimit",
        "limit reached",
        "hit your limit",
        "hit your usage",
        "quota",
        "insufficient balance",
        "insufficient_quota",
        "insufficient credit",
        "credit balance",
        "out of credits",
        "balance is too low",
        "payment required",
        "too many requests",
        "한도",
        "잔액",
    ];
    WORDS.iter().any(|w| t.contains(w)) || has_code(&t, "402") || has_code(&t, "429")
}

/// `...limit reached|1761300000` (Claude) carries the reset as epoch seconds after a bar.
pub fn reset_epoch_after_bar(text: &str) -> Option<i64> {
    let pos = text.rfind('|')?;
    let digits: String = text[pos + 1..].chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.len() < 9 {
        return None;
    }
    crate::time::epoch_to_ms(digits.parse::<f64>().ok()?)
}

pub fn title_case(word: &str) -> String {
    let mut c = word.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

/// Model ids as people say them: `gpt-6.1-sol` → "GPT-6.1 Sol", `claude-opus-5-5` → "Opus 5.5",
/// `gemini-4-argon-high` → "Gemini 4 Argon high".
pub fn pretty_model(id: &str) -> String {
    let id = id.trim();
    if id.is_empty() {
        return String::new();
    }
    let lower = id.to_lowercase();
    if let Some(rest) = lower.strip_prefix("claude-") {
        let parts: Vec<&str> = rest.split('-').collect();
        let name = parts.first().map(|p| title_case(p)).unwrap_or_default();
        let version: Vec<&str> = parts[1..].iter().copied().filter(|p| p.len() <= 2 && p.chars().all(|c| c.is_ascii_digit())).collect();
        return if version.is_empty() { name } else { format!("{} {}", name, version.join(".")) };
    }
    if let Some(rest) = lower.strip_prefix("gpt-") {
        if rest == "6-thinking" {
            return "GPT-6 Sol".into();
        }
        if rest == "6-2-thinking" || rest == "6.2-thinking" {
            return "GPT-6.2 Sol".into();
        }
        let mut parts = rest.split('-');
        let version = parts.next().unwrap_or("");
        let tail: Vec<String> = parts.map(title_case).collect();
        return if tail.is_empty() { format!("GPT-{version}") } else { format!("GPT-{version} {}", tail.join(" ")) };
    }
    let parts: Vec<&str> = id.split(['-', '_']).collect();
    let efforts = ["low", "medium", "high", "xhigh", "max"];
    parts
        .iter()
        .enumerate()
        .map(|(i, p)| if i > 0 && efforts.contains(&p.to_lowercase().as_str()) { p.to_lowercase() } else { title_case(p) })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Harness provider names as labels: `coral` → "Coral 1", `river2` → "River 2".
pub fn provider_label(raw: &str) -> String {
    let lower = raw.trim().to_lowercase();
    let split = lower.find(|c: char| c.is_ascii_digit()).unwrap_or(lower.len());
    let (name, num) = lower.split_at(split);
    let base = match name {
        "coral" => "Coral",
        "river" => "River",
        "radeon" => "Radeon",
        "bai" => return "B.AI".into(),
        "hive" => return "Hive".into(),
        "anthropic" => return "Anthropic 크레딧".into(),
        "deepseek" => return "DeepSeek 직통".into(),
        "explabs" => return "Exp".into(),
        "" => return "DeepSeek".into(),
        other => return title_case(other),
    };
    match (base, num) {
        ("Coral", "") => "Coral 1".into(),
        (b, "") => b.into(),
        (b, n) => format!("{b} {n}"),
    }
}

/// `someone42@gmail.com` → "som…@gmail.com". Names stay as they are.
pub fn mask_email(s: &str) -> String {
    match s.split_once('@') {
        Some((user, domain)) => format!("{}…@{}", user.chars().take(3).collect::<String>(), domain),
        None => s.to_string(),
    }
}

/// FNV-1a 64-bit as 12 hex characters: a stable key that does not show the raw account id.
pub fn short_hash(s: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{:016x}", h)[..12].to_string()
}

pub fn basename(path: &str) -> String {
    path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or(path).to_string()
}

/// Same folder regardless of case, separators or a trailing slash.
pub fn norm_path(path: &str) -> String {
    path.trim().replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// Converts a `file:///c%3A/Users/...` workspace URI (UTF-8 percent-encoded) into a local path.
pub fn file_uri_to_path(uri: &str) -> Option<String> {
    let raw = uri.trim();
    let rest = raw.strip_prefix("file:///").or_else(|| raw.strip_prefix("file://"))?;
    let bytes = rest.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let hex = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    };
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    let decoded = String::from_utf8(out).ok()?;
    let trimmed = decoded.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut path = trimmed.replace('/', "\\");
    // Normalize lowercase Windows drive letter (`d:\` → `D:\`).
    let pb = path.as_bytes();
    if pb.len() >= 2 && pb[0].is_ascii_lowercase() && pb[1] == b':' {
        let up = (pb[0] as char).to_ascii_uppercase();
        path.replace_range(0..1, &up.to_string());
    }
    // Keep root `D:\`, strip trailing slash on deeper folders.
    if path.len() > 3 {
        while path.ends_with('\\') && path.len() > 3 {
            path.pop();
        }
    }
    Some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quota_words() {
        assert!(looks_like_quota("Claude AI usage limit reached|1761300000"));
        assert!(looks_like_quota("You've hit your usage limit. Try again in 3 days."));
        assert!(looks_like_quota("HTTP 402 Payment Required"));
        assert!(looks_like_quota("status 429 Too Many Requests"));
        assert!(looks_like_quota("잔액이 부족합니다"));
        assert!(!looks_like_quota("read 4029 lines, all good"));
        assert!(!looks_like_quota("tests passed"));
    }

    #[test]
    fn reset_after_bar() {
        assert_eq!(reset_epoch_after_bar("usage limit reached|1761300000"), Some(1_761_300_000_000));
        assert_eq!(reset_epoch_after_bar("limit reached"), None);
    }

    #[test]
    fn model_names() {
        assert_eq!(pretty_model("claude-opus-5-5"), "Opus 5.5");
        assert_eq!(pretty_model("claude-sonnet-5-5-20261001"), "Sonnet 5.5");
        assert_eq!(pretty_model("gpt-6.1-sol"), "GPT-6.1 Sol");
        assert_eq!(pretty_model("gpt-6-2-thinking"), "GPT-6.2 Sol");
        assert_eq!(pretty_model("gpt-6-pro"), "GPT-6 Pro");
        assert_eq!(pretty_model("gemini-4-argon-high"), "Gemini 4 Argon high");
        assert_eq!(pretty_model("gemini-4-neon-xhigh"), "Gemini 4 Neon xhigh");
        assert_eq!(pretty_model("flash"), "Flash");
    }

    #[test]
    fn file_uri_decodes_windows_and_korean() {
        assert_eq!(file_uri_to_path("file:///d%3A/"), Some("D:\\".into()));
        assert_eq!(
            file_uri_to_path("file:///c%3A/Users/me/OneDrive/%EB%B0%94%ED%83%95%20%ED%99%94%EB%A9%B4/relay/"),
            Some("C:\\Users\\me\\OneDrive\\바탕 화면\\relay".into())
        );
        assert_eq!(file_uri_to_path("https://example.com"), None);
    }

    #[test]
    fn provider_names() {
        assert_eq!(provider_label("coral"), "Coral 1");
        assert_eq!(provider_label("coral3"), "Coral 3");
        assert_eq!(provider_label("river2"), "River 2");
        assert_eq!(provider_label("bai"), "B.AI");
        assert_eq!(provider_label("radeon4"), "Radeon 4");
    }

    #[test]
    fn misc() {
        assert_eq!(short("가나다라마바", 4), "가나다…");
        assert_eq!(short("abc", 4), "abc");
        assert_eq!(mask_email("someone42@gmail.com"), "som…@gmail.com");
        assert_eq!(short_hash("a"), short_hash("a"));
        assert_ne!(short_hash("a"), short_hash("b"));
        assert_eq!(basename("C:\\x\\y\\file.rs"), "file.rs");
        assert_eq!(norm_path("C:/Users/X/"), norm_path("c:\\users\\x"));
    }
}
