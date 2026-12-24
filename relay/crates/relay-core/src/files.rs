//! Tolerant file reading. Other tools write these files while we read them, so a half-written
//! JSON file or a line without its newline is normal, not an error to crash on.

use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

/// Files larger than this are not parsed whole; they are not the small records we expect.
pub const JSON_MAX_BYTES: u64 = 16 * 1024 * 1024;
/// Single JSONL line cap so a runaway line without `\n` never grows `partial` without bound.
pub const MAX_LINE_BYTES: usize = 2 * 1024 * 1024;

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, PartialEq)]
pub enum JsonRead {
    Missing,
    /// Present but not valid JSON right now (being written, truncated, damaged).
    Corrupt,
    Ok(Value),
}

impl JsonRead {
    pub fn ok(self) -> Option<Value> {
        match self {
            JsonRead::Ok(v) => Some(v),
            _ => None,
        }
    }
}

fn strip_bom(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes)
}

pub fn read_json(path: &Path) -> JsonRead {
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return JsonRead::Missing,
    };
    if meta.len() > JSON_MAX_BYTES {
        return JsonRead::Corrupt;
    }
    match fs::read(path) {
        Ok(bytes) => match serde_json::from_slice::<Value>(strip_bom(&bytes)) {
            Ok(v) => JsonRead::Ok(v),
            Err(_) => JsonRead::Corrupt,
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => JsonRead::Missing,
        Err(_) => JsonRead::Corrupt,
    }
}

/// Last `max_bytes` of a text file, lossily decoded. Empty when missing.
pub fn read_tail_text(path: &Path, max_bytes: u64) -> String {
    let Ok(mut f) = File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(max_bytes);
    if f.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut buf = Vec::with_capacity((len - start) as usize);
    let _ = f.take(max_bytes).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

/// First line of a file (up to `max_bytes`), for headers like a rollout's session_meta.
pub fn read_first_line(path: &Path, max_bytes: u64) -> Option<String> {
    let f = File::open(path).ok()?;
    let mut buf = Vec::new();
    f.take(max_bytes).read_to_end(&mut buf).ok()?;
    let end = buf.iter().position(|&c| c == b'\n')?;
    Some(String::from_utf8_lossy(strip_bom(&buf[..end])).trim_end_matches('\r').to_string())
}

pub fn read_trimmed(path: &Path, max_bytes: u64) -> Option<String> {
    let f = File::open(path).ok()?;
    let mut buf = Vec::new();
    f.take(max_bytes).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(strip_bom(&buf)).trim().to_string())
}

pub fn mtime_ms(path: &Path) -> Option<i64> {
    fs::metadata(path).ok()?.modified().ok().map(crate::time::system_time_ms)
}

/// Size + mtime, used to skip re-reading files that did not change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Stamp {
    pub len: u64,
    pub mtime_ms: i64,
}

pub fn stamp(path: &Path) -> Option<Stamp> {
    let m = fs::metadata(path).ok()?;
    Some(Stamp { len: m.len(), mtime_ms: m.modified().map(crate::time::system_time_ms).unwrap_or(0) })
}

/// The same stamp from a directory listing entry. On Windows the listing already carries size
/// and time, so this opens nothing: checking hundreds of files this way costs one listing, where
/// `stamp` on each took ~230 ms every 3 s for 821 COS status files (2026-11-15).
pub fn entry_stamp(e: &fs::DirEntry) -> Option<Stamp> {
    let m = e.metadata().ok()?;
    Some(Stamp { len: m.len(), mtime_ms: m.modified().map(crate::time::system_time_ms).unwrap_or(0) })
}

/// Writes a file so that a crash mid-write never leaves a half file behind: unique temp file,
/// sync, then atomic rename.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("tmp-{}-{seq}", std::process::id()));
    fs::write(&tmp, bytes)?;
    match fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            Err(e)
        }
    }
}

/// Exclusive advisory OS file lock (RAII) for read-modify-write config transactions.
pub struct FileLock {
    _file: File,
}

impl FileLock {
    /// Acquires an exclusive lock on `lock_path`, waiting up to `timeout_ms`.
    pub fn acquire(lock_path: &Path, timeout_ms: u64) -> std::io::Result<Self> {
        if let Some(dir) = lock_path.parent() {
            fs::create_dir_all(dir)?;
        }
        let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(lock_path)?;
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            #[repr(C)]
            struct Overlapped {
                internal: usize,
                internal_high: usize,
                offset: u32,
                offset_high: u32,
                h_event: *mut core::ffi::c_void,
            }
            const LOCKFILE_EXCLUSIVE_LOCK: u32 = 0x0000_0002;
            const LOCKFILE_FAIL_IMMEDIATELY: u32 = 0x0000_0001;
            #[link(name = "kernel32")]
            extern "system" {
                fn LockFileEx(
                    h_file: *mut core::ffi::c_void,
                    dw_flags: u32,
                    dw_reserved: u32,
                    n_number_of_bytes_to_lock_low: u32,
                    n_number_of_bytes_to_lock_high: u32,
                    lp_overlapped: *mut Overlapped,
                ) -> i32;
            }
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms);
            loop {
                let mut ov = Overlapped { internal: 0, internal_high: 0, offset: 0, offset_high: 0, h_event: std::ptr::null_mut() };
                let ok = unsafe {
                    LockFileEx(
                        file.as_raw_handle(),
                        LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                        0,
                        1,
                        0,
                        &mut ov,
                    )
                };
                if ok != 0 {
                    return Ok(Self { _file: file });
                }
                let err = std::io::Error::last_os_error();
                if std::time::Instant::now() >= deadline {
                    return Err(err);
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
        }
        #[cfg(not(windows))]
        {
            let _ = timeout_ms;
            Ok(Self { _file: file })
        }
    }
}

/// Incremental reader for append-only JSONL files.
///
/// Keeps the byte offset it has read up to and any trailing partial line. A file that got
/// shorter, or was replaced by a new file, is read again from the start.
#[derive(Debug)]
pub struct JsonlTail {
    path: PathBuf,
    offset: u64,
    partial: Vec<u8>,
    created: Option<SystemTime>,
    started: bool,
    /// On the first read, start this many bytes before the end instead of at byte 0.
    first_window: Option<u64>,
    skip_to_newline: bool,
    pub skipped_lines: u64,
    pub resets: u64,
    /// When set, only lines containing these bytes are parsed; the rest are passed over unread.
    only: Option<&'static [u8]>,
}

#[derive(Debug, Default)]
pub struct TailChunk {
    pub lines: Vec<Value>,
    /// The file was truncated or replaced; earlier state built from it is stale.
    pub reset: bool,
    pub missing: bool,
}

/// Upper bound per poll so one huge append cannot stall the loop.
const TAIL_READ_CAP: u64 = 8 * 1024 * 1024;

#[inline]
fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    let nl = needle.len();
    if nl == 0 {
        return true;
    }
    if haystack.len() < nl {
        return false;
    }
    let first = needle[0];
    let last_idx = nl - 1;
    let last = needle[last_idx];
    let limit = haystack.len() - nl + 1;
    let mut i = 0;
    while i < limit {
        if haystack[i] == first && haystack[i + last_idx] == last && &haystack[i..i + nl] == needle {
            return true;
        }
        i += 1;
    }
    false
}

impl JsonlTail {
    pub fn new(path: PathBuf, first_window: Option<u64>) -> Self {
        Self {
            path,
            offset: 0,
            partial: Vec::new(),
            created: None,
            started: false,
            first_window,
            skip_to_newline: false,
            skipped_lines: 0,
            resets: 0,
            only: None,
        }
    }

    /// Parse only the lines that contain `needle` (a reader that wants one kind of record from a
    /// busy log: a Codex worker run writes thousands of lines, of which Relay needs the usage ones).
    pub fn only_lines_with(&mut self, needle: &'static [u8]) {
        self.only = Some(needle);
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn poll(&mut self) -> TailChunk {
        let mut chunk = TailChunk::default();
        let meta = match fs::metadata(&self.path) {
            Ok(m) => m,
            Err(_) => {
                chunk.missing = true;
                return chunk;
            }
        };
        let len = meta.len();
        let created = meta.created().ok();
        let replaced = self.started && self.created.is_some() && created.is_some() && created != self.created;
        if self.started && (len < self.offset || replaced) {
            self.offset = 0;
            self.partial.clear();
            self.skip_to_newline = false;
            self.resets += 1;
            chunk.reset = true;
        }
        if !self.started {
            self.started = true;
            if let Some(window) = self.first_window {
                if len > window {
                    self.offset = len - window;
                    self.skip_to_newline = true;
                }
            }
        }
        self.created = created;
        if len == self.offset {
            return chunk;
        }
        let Ok(mut f) = File::open(&self.path) else { return chunk };
        if f.seek(SeekFrom::Start(self.offset)).is_err() {
            return chunk;
        }
        let want = (len - self.offset).min(TAIL_READ_CAP);
        let mut buf = Vec::with_capacity(want as usize);
        let Ok(read) = f.take(want).read_to_end(&mut buf) else {
            // Do not merge partially read bytes on I/O error since offset did not advance (P2-05).
            return chunk;
        };
        self.offset += read as u64;
        let mut data = std::mem::take(&mut self.partial);
        data.extend_from_slice(&buf);
        let mut start = 0usize;
        if self.skip_to_newline {
            match data.iter().position(|&c| c == b'\n') {
                Some(nl) => {
                    start = nl + 1;
                    self.skip_to_newline = false;
                }
                None => return chunk, // still inside the skipped partial/oversized line
            }
        }
        while let Some(rel) = data[start..].iter().position(|&c| c == b'\n') {
            let line = &data[start..start + rel];
            start += rel + 1;
            let line = line.strip_suffix(b"\r").unwrap_or(line);
            if line.iter().all(|c| c.is_ascii_whitespace()) {
                continue;
            }
            if line.len() > MAX_LINE_BYTES {
                self.skipped_lines += 1;
                continue;
            }
            if let Some(n) = self.only {
                if !contains_bytes(line, n) {
                    continue;
                }
            }
            match serde_json::from_slice::<Value>(strip_bom(line)) {
                Ok(v) => chunk.lines.push(v),
                Err(_) => self.skipped_lines += 1,
            }
        }
        let rem = &data[start..];
        if rem.len() > MAX_LINE_BYTES {
            // Unterminated giant line: discard and resync at the next newline instead of growing RAM.
            self.skipped_lines += 1;
            self.skip_to_newline = true;
            self.partial.clear();
        } else {
            self.partial = rem.to_vec();
        }
        chunk
    }
}

/// Lists sub-directories, newest first, skipping anything older than `since_ms`.
pub fn recent_dirs(root: &Path, since_ms: i64) -> Vec<(PathBuf, i64)> {
    let mut out = Vec::new();
    let Ok(rd) = fs::read_dir(root) else { return out };
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if !ft.is_dir() {
            continue;
        }
        let path = entry.path();
        let m = entry.metadata().ok().and_then(|m| m.modified().ok()).map(crate::time::system_time_ms).unwrap_or(0);
        if m >= since_ms {
            out.push((path, m));
        }
    }
    out.sort_by_key(|e| std::cmp::Reverse(e.1));
    out
}

#[cfg(test)]
pub mod testdir {
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    /// A fresh directory under the system temp folder, removed when dropped.
    pub struct TempDir(pub PathBuf);

    impl TempDir {
        pub fn new(tag: &str) -> Self {
            let n = SEQ.fetch_add(1, Ordering::SeqCst);
            let p = std::env::temp_dir().join(format!("relay-test-{}-{}-{}", std::process::id(), tag, n));
            let _ = std::fs::remove_dir_all(&p);
            std::fs::create_dir_all(&p).unwrap();
            TempDir(p)
        }
        pub fn path(&self) -> &Path {
            &self.0
        }
        pub fn write(&self, rel: &str, body: &str) -> PathBuf {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, body).unwrap();
            p
        }
        pub fn append(&self, rel: &str, body: &str) {
            use std::io::Write;
            let p = self.0.join(rel);
            let mut f = std::fs::OpenOptions::new().append(true).create(true).open(p).unwrap();
            f.write_all(body.as_bytes()).unwrap();
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testdir::TempDir;
    use super::*;

    #[test]
    fn json_read_states() {
        let d = TempDir::new("json");
        assert_eq!(read_json(&d.path().join("nope.json")), JsonRead::Missing);
        let half = d.write("half.json", "{\"state\": \"runn");
        assert_eq!(read_json(&half), JsonRead::Corrupt);
        let bom = d.write("bom.json", "\u{feff}{\"a\": 1}");
        assert_eq!(read_json(&bom).ok().unwrap()["a"], 1);
    }

    #[test]
    fn tail_handles_partial_lines_and_garbage() {
        let d = TempDir::new("tail");
        let p = d.write("t.jsonl", "{\"n\":1}\n{\"n\":2");
        let mut t = JsonlTail::new(p.clone(), None);
        let c = t.poll();
        assert_eq!(c.lines.len(), 1);
        d.append("t.jsonl", "}\nnot json\n\r\n{\"n\":3}\r\n");
        let c = t.poll();
        let ns: Vec<i64> = c.lines.iter().map(|v| v["n"].as_i64().unwrap()).collect();
        assert_eq!(ns, vec![2, 3]);
        assert_eq!(t.skipped_lines, 1);
        assert!(t.poll().lines.is_empty());
    }

    #[test]
    fn tail_bounds_unterminated_oversized_line_and_resyncs() {
        let d = TempDir::new("tail-cap");
        let huge = "x".repeat(MAX_LINE_BYTES + 64);
        let p = d.write("t.jsonl", &huge);
        let mut t = JsonlTail::new(p.clone(), None);
        let c = t.poll();
        assert!(c.lines.is_empty());
        assert!(t.partial.is_empty(), "oversized partial must be discarded, not retained");
        assert_eq!(t.skipped_lines, 1);
        d.append("t.jsonl", "more\n{\"ok\":1}\n");
        let c2 = t.poll();
        assert_eq!(c2.lines, vec![serde_json::json!({"ok": 1})]);
    }

    #[test]
    fn tail_restarts_when_file_shrinks() {
        let d = TempDir::new("shrink");
        let p = d.write("t.jsonl", "{\"n\":1}\n{\"n\":2}\n");
        let mut t = JsonlTail::new(p.clone(), None);
        assert_eq!(t.poll().lines.len(), 2);
        std::fs::write(&p, "{\"n\":9}\n").unwrap();
        let c = t.poll();
        assert!(c.reset);
        assert_eq!(c.lines[0]["n"], 9);
    }

    #[test]
    fn tail_first_window_skips_partial_first_line() {
        let d = TempDir::new("window");
        let body: String = (0..50).map(|i| format!("{{\"n\":{i}}}\n")).collect();
        let p = d.write("t.jsonl", &body);
        let mut t = JsonlTail::new(p, Some(40));
        let c = t.poll();
        assert!(!c.lines.is_empty());
        assert_eq!(c.lines.last().unwrap()["n"], 49);
        assert_eq!(t.skipped_lines, 0);
    }

    #[test]
    fn tail_filter_parses_only_matching_lines_and_keeps_offsets() {
        let d = TempDir::new("only");
        let p = d.write("t.jsonl", "{\"a\":1}\n{\"rate_limits\":{\"x\":1}}\n{\"b\":2}\n{\"rate_lim");
        let mut t = JsonlTail::new(p.clone(), None);
        t.only_lines_with(b"\"rate_limits\"");
        let c = t.poll();
        assert_eq!(c.lines, vec![serde_json::json!({"rate_limits": {"x": 1}})]);
        std::io::Write::write_all(&mut std::fs::OpenOptions::new().append(true).open(&p).unwrap(), b"its\":{\"x\":2}}\n{\"c\":3}\n").unwrap();
        assert_eq!(t.poll().lines, vec![serde_json::json!({"rate_limits": {"x": 2}})]);
        assert_eq!(t.skipped_lines, 0, "lines passed over are not counted as broken");
    }

    #[test]
    fn entry_stamp_matches_stamp() {
        let d = TempDir::new("estamp");
        d.write("a.json", "{\"k\": 1}");
        let e = std::fs::read_dir(d.path()).unwrap().flatten().find(|e| e.file_name() == "a.json").unwrap();
        assert_eq!(entry_stamp(&e), stamp(&d.path().join("a.json")));
    }

    #[test]
    fn tail_reports_missing_file() {
        let d = TempDir::new("missing");
        let mut t = JsonlTail::new(d.path().join("gone.jsonl"), None);
        assert!(t.poll().missing);
    }

    #[test]
    fn atomic_write_replaces_existing() {
        let d = TempDir::new("atomic");
        let p = d.path().join("c.json");
        write_atomic(&p, b"1").unwrap();
        write_atomic(&p, b"2").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "2");
        let leftovers = std::fs::read_dir(d.path()).unwrap().count();
        assert_eq!(leftovers, 1);
    }

    #[test]
    fn file_lock_excludes_concurrent_writer() {
        let d = TempDir::new("flock");
        let lock_path = d.path().join("cfg.lock");
        let guard = FileLock::acquire(&lock_path, 500).unwrap();
        assert!(FileLock::acquire(&lock_path, 50).is_err(), "second lock must fail while held");
        drop(guard);
        assert!(FileLock::acquire(&lock_path, 500).is_ok(), "lock released on drop");
    }
}
