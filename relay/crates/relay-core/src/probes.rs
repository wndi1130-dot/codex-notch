//! Asking the vendors' own CLIs for usage, off the main loop.
//!
//! - At most one process per vendor at a time; each probe has a hard timeout and its own kill-on-close
//!   Windows Job Object so grandchildren holding stdout pipes can never block `reader.join()` forever.
//! - Dropping `Probes` (e.g. engine rebuild after a panic) terminates every active probe job first.
//! - Codex probes tag their account generation (`gen`) so late answers from a previous login are dropped.

use crate::state::Vendor;
use serde_json::Value;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const CLAUDE_EVERY_MS: i64 = 10 * 60_000;
pub const CODEX_EVERY_MS: i64 = 5 * 60_000;
pub const AGY_EVERY_MS: i64 = 20 * 60_000;
const CLAUDE_TIMEOUT: Duration = Duration::from_secs(300);
const CODEX_TIMEOUT: Duration = Duration::from_secs(45);
const AGY_TIMEOUT: Duration = Duration::from_secs(300);
const MIN_GAP_MS: i64 = 30_000;
const BACKOFF_MS: [i64; 4] = [2 * 60_000, 5 * 60_000, 10 * 60_000, 20 * 60_000];
const MISSING_EXE_RETRY_MS: i64 = 30_000;

fn current_exe(slot: &mut Option<PathBuf>, find: impl FnOnce() -> Option<PathBuf>) -> Option<PathBuf> {
    if !slot.as_ref().is_some_and(|p| p.is_file()) {
        *slot = find();
    }
    slot.clone()
}

#[derive(Debug)]
pub enum ProbeResult {
    Claude { gen: u64, account_key: Option<String>, finished_ms: i64, output: Result<String, String> },
    Codex { gen: u64, finished_ms: i64, output: Result<Value, String> },
    /// `gen` + `started_ms`: an answer from a previous account generation or started before an
    /// account switch is dropped (resilient even across wall-clock setbacks).
    Agy { gen: u64, started_ms: i64, finished_ms: i64, output: Result<String, String> },
}

pub const AGY_YIELD_CAP_MS: i64 = 6 * 60_000;

/// Kill-on-close job object for probe processes.
pub struct Job {
    #[cfg(windows)]
    handle: windows_sys::Win32::Foundation::HANDLE,
}

// SAFETY: a job handle is a kernel object handle; using it from several threads is allowed.
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Job {
    #[cfg(windows)]
    pub fn new() -> Option<Job> {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                CloseHandle(handle);
                return None;
            }
            Some(Job { handle })
        }
    }

    #[cfg(not(windows))]
    pub fn new() -> Option<Job> {
        Some(Job {})
    }

    pub fn terminate(&self) {
        #[cfg(windows)]
        unsafe {
            windows_sys::Win32::System::JobObjects::TerminateJobObject(self.handle, 1);
        }
    }

    pub fn assign(&self, child: &Child) -> bool {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
            unsafe { AssignProcessToJobObject(self.handle, child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE) != 0 }
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            true
        }
    }
}

#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.handle);
        }
    }
}

fn no_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

/// Runs a command, returns stdout, kills it and any grandchildren holding its pipe after `timeout`
/// or exit (VSM #06: never hangs forever on `reader.join()`).
pub fn run_with_timeout(cmd: Command, timeout: Duration, job: Option<&Job>) -> Result<String, String> {
    if let Some(j) = job {
        run_in(cmd, timeout, Some(j), true)
    } else {
        let own = Job::new();
        run_in(cmd, timeout, own.as_ref(), true)
    }
}

fn run_in(mut cmd: Command, timeout: Duration, job: Option<&Job>, end_job: bool) -> Result<String, String> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("실행 못 함: {e}"))?;
    if let Some(j) = job {
        // P1-01: fail closed if child cannot be isolated in its Job Object (prevents orphan grandchildren).
        if !j.assign(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("프로브 작업 격리(Job Object) 할당 실패".into());
        }
    }
    let mut stdout = child.stdout.take().ok_or("출력 없음")?;
    let (out_tx, out_rx) = channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout.read_to_end(&mut buf);
        let _ = out_tx.send(buf);
    });
    let start = Instant::now();
    let end = |child: &mut Child| {
        if let (true, Some(j)) = (end_job, job) {
            j.terminate();
        }
        let _ = child.kill();
        let _ = child.wait();
    };
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if start.elapsed() > timeout => {
                end(&mut child);
                return Err("시간 초과".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => {
                end(&mut child);
                return Err(e.to_string());
            }
        }
    }
    // Brief grace for clean flush (e.g. agy language server exit), bounded strictly by remaining timeout or 2s.
    let grace = Duration::from_secs(2).min(timeout.saturating_sub(start.elapsed()));
    if let Ok(out) = out_rx.recv_timeout(grace) {
        end(&mut child);
        return Ok(String::from_utf8_lossy(&out).into_owned());
    }
    // Terminate leftover grandchildren holding stdout pipe so the reader exits promptly.
    end(&mut child);
    let out = out_rx.recv_timeout(Duration::from_secs(3)).unwrap_or_default();
    Ok(String::from_utf8_lossy(&out).into_owned())
}

pub fn find_agy(home: &Path) -> Option<PathBuf> {
    if let Ok(p) = std::env::var("AGY_EXECUTABLE") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    let p = home.join("AppData/Local/agy/bin/agy.exe");
    p.is_file().then_some(p)
}

pub fn agy_read(exe: &Path, work_dir: Option<&Path>, job: Option<&Job>) -> Result<String, String> {
    let mut cmd = Command::new(exe);
    cmd.args(["-p", "/usage", "--output-format", "json"]);
    if let Some(d) = work_dir {
        cmd.current_dir(d);
    }
    if let Some(j) = job {
        run_in(cmd, AGY_TIMEOUT, Some(j), true)
    } else {
        let own = Job::new();
        run_in(cmd, AGY_TIMEOUT, own.as_ref(), true)
    }
}

const LOGIN_OVERRIDES: [&str; 3] = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

pub fn claude_command(exe: &Path) -> Command {
    let is_cmd = exe.extension().map(|e| e.eq_ignore_ascii_case("cmd")).unwrap_or(false);
    let mut cmd = if is_cmd {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(exe);
        c
    } else {
        Command::new(exe)
    };
    cmd.args(["-p", "/usage", "--no-session-persistence", "--strict-mcp-config", "--setting-sources=", "--output-format", "text"]);
    for v in LOGIN_OVERRIDES {
        cmd.env_remove(v);
    }
    cmd
}

fn version_key(name: &str) -> Vec<i64> {
    name.split('.').map(|p| p.parse::<i64>().unwrap_or(-1)).collect()
}

pub fn find_claude(home: &Path) -> Option<PathBuf> {
    let mut roots = vec![home.join("AppData/Roaming/Claude/claude-code"), home.join("AppData/Local/Claude-3p/claude-code")];
    if let Ok(rd) = std::fs::read_dir(home.join("AppData/Local/Packages")) {
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().starts_with("Claude_") {
                roots.push(e.path().join("LocalCache/Roaming/Claude/claude-code"));
            }
        }
    }
    let mut builds: Vec<(Vec<i64>, PathBuf)> = Vec::new();
    for r in roots {
        if let Ok(rd) = std::fs::read_dir(&r) {
            for e in rd.flatten() {
                let version = version_key(&e.file_name().to_string_lossy());
                let direct = e.path().join("claude.exe");
                if direct.is_file() {
                    builds.push((version, direct));
                    continue;
                }
                if let Ok(inner) = std::fs::read_dir(e.path()) {
                    if let Some(exe) = inner.flatten().map(|i| i.path().join("claude.exe")).find(|p| p.is_file()) {
                        builds.push((version, exe));
                    }
                }
            }
        }
    }
    builds.sort_by(|a, b| b.0.cmp(&a.0));
    builds.into_iter().next().map(|b| b.1).or_else(|| {
        let shim = home.join("AppData/Roaming/npm/claude.cmd");
        shim.is_file().then_some(shim)
    })
}

pub fn find_codex(home: &Path) -> Option<PathBuf> {
    if let Ok(p) = std::env::var("CODEX_EXECUTABLE") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }
    let root = home.join("AppData/Local/OpenAI/Codex/bin");
    let mut best: Option<(i64, PathBuf)> = None;
    for e in std::fs::read_dir(root).ok()?.flatten() {
        let exe = e.path().join("codex.exe");
        if let Some(m) = crate::files::mtime_ms(&exe) {
            if best.as_ref().map(|b| m > b.0).unwrap_or(true) {
                best = Some((m, exe));
            }
        }
    }
    best.map(|b| b.1)
}

/// One `account/rateLimits/read` from a short-lived `codex app-server`.
pub fn codex_read(exe: &Path, job: Option<&Job>, work_dir: Option<&Path>) -> Result<Value, String> {
    let mut cmd = Command::new(exe);
    if let Some(d) = work_dir {
        cmd.current_dir(d);
    }
    cmd.arg("app-server").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| format!("실행 못 함: {e}"))?;
    if let Some(j) = job {
        if !j.assign(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Codex 프로브 작업 격리(Job Object) 할당 실패".into());
        }
    }
    let result = (|| {
        let mut stdin = child.stdin.take().ok_or("입력 없음")?;
        let stdout = child.stdout.take().ok_or("출력 없음")?;
        let (tx, rx) = channel::<String>();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let deadline = Instant::now() + CODEX_TIMEOUT;
        let mut send = |v: Value| -> Result<(), String> { writeln!(stdin, "{v}").map_err(|e| e.to_string()) };
        let wait_for = |id: i64| -> Result<Value, String> {
            loop {
                // VSM #27: enforce hard deadline before pulling queued notifications.
                let now = Instant::now();
                if now >= deadline {
                    return Err("시간 초과".into());
                }
                let left = deadline.saturating_duration_since(now);
                match rx.recv_timeout(left) {
                    Ok(line) => {
                        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                        if v["id"].as_i64() != Some(id) {
                            continue;
                        }
                        if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
                            return Err(err["message"].as_str().unwrap_or("app-server 오류").to_string());
                        }
                        return Ok(v["result"].clone());
                    }
                    Err(RecvTimeoutError::Timeout) => return Err("시간 초과".into()),
                    Err(RecvTimeoutError::Disconnected) => return Err("app-server 가 끝남".into()),
                }
            }
        };
        send(serde_json::json!({"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "relay", "title": "Relay", "version": env!("CARGO_PKG_VERSION")}}}))?;
        wait_for(1)?;
        send(serde_json::json!({"method": "initialized", "params": {}}))?;
        send(serde_json::json!({"id": 2, "method": "account/rateLimits/read", "params": {}}))?;
        wait_for(2)
    })();
    if let Some(j) = job {
        j.terminate();
    }
    let _ = child.kill();
    let _ = child.wait();
    result
}

/// Active per-run jobs tracked so `Probes::drop` terminates all in-flight probes cleanly and
/// permanently rejects late registrations from delayed worker threads (VSM #07, P1-03).
#[derive(Default)]
struct ActiveJobsInner {
    closed: bool,
    list: Vec<Arc<Job>>,
}

#[derive(Default)]
struct ActiveJobs {
    inner: Mutex<ActiveJobsInner>,
}

impl ActiveJobs {
    /// Returns `false` if `Probes` has already been dropped so the caller must abort without spawning.
    fn register(&self, j: Arc<Job>) -> bool {
        let Ok(mut g) = self.inner.lock() else { return false };
        if g.closed {
            j.terminate();
            return false;
        }
        g.list.push(j);
        true
    }
    fn remove(&self, j: &Arc<Job>) {
        if let Ok(mut g) = self.inner.lock() {
            g.list.retain(|x| !Arc::ptr_eq(x, j));
        }
    }
    fn terminate_all(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.closed = true;
            for j in g.list.drain(..) {
                j.terminate();
            }
        }
    }
}

pub struct Probes {
    tx: Sender<ProbeResult>,
    rx: Receiver<ProbeResult>,
    active_jobs: Arc<ActiveJobs>,
    work_dir: Option<PathBuf>,
    home: PathBuf,
    claude_exe: Option<PathBuf>,
    codex_exe: Option<PathBuf>,
    agy_exe: Option<PathBuf>,
    claude_running: bool,
    codex_running: bool,
    agy_running: bool,
    claude_next: i64,
    codex_next: i64,
    agy_next: i64,
    claude_last_start: i64,
    codex_last_start: i64,
    agy_last_start: i64,
    agy_yield_since: Option<i64>,
    agy_urgent: bool,
    pub claude_failures: u32,
    pub codex_failures: u32,
    pub agy_failures: u32,
}

impl Drop for Probes {
    fn drop(&mut self) {
        self.active_jobs.terminate_all();
    }
}

impl Probes {
    pub fn new(home: &Path, now: i64, work_dir: Option<PathBuf>) -> Self {
        let (tx, rx) = channel();
        Self {
            tx,
            rx,
            active_jobs: Arc::new(ActiveJobs::default()),
            work_dir,
            home: home.to_path_buf(),
            claude_exe: find_claude(home),
            codex_exe: find_codex(home),
            agy_exe: find_agy(home),
            claude_running: false,
            codex_running: false,
            agy_running: false,
            claude_next: now + 15_000,
            codex_next: now + 3_000,
            agy_next: now + 20_000,
            claude_last_start: 0,
            codex_last_start: 0,
            agy_last_start: 0,
            agy_yield_since: None,
            agy_urgent: false,
            claude_failures: 0,
            codex_failures: 0,
            agy_failures: 0,
        }
    }

    pub fn has_claude(&self) -> bool {
        self.claude_exe.is_some()
    }
    pub fn has_codex(&self) -> bool {
        self.codex_exe.is_some()
    }
    pub fn has_agy(&self) -> bool {
        self.agy_exe.is_some()
    }

    pub fn want_claude_now(&mut self, now: i64) {
        self.claude_next = self.claude_next.min((self.claude_last_start + MIN_GAP_MS).max(now));
    }
    pub fn want_codex_now(&mut self, now: i64) {
        self.codex_next = self.codex_next.min((self.codex_last_start + MIN_GAP_MS).max(now));
    }
    /// User-initiated single-vendor refresh: clears failure backoff and schedules immediately.
    pub fn force_vendor_now(&mut self, v: Vendor, now: i64) {
        match v {
            Vendor::Claude => {
                self.claude_failures = 0;
                self.claude_next = now;
            }
            Vendor::Openai => {
                self.codex_failures = 0;
                self.codex_next = now;
            }
            Vendor::Google => {
                self.agy_account_changed(now);
            }
        }
    }
    pub fn claude_not_before(&mut self, t: i64) {
        self.claude_next = self.claude_next.max(t);
    }
    pub fn agy_not_before(&mut self, t: i64) {
        self.agy_next = self.agy_next.max(t);
    }
    pub fn agy_due(&self, now: i64) -> bool {
        !self.agy_running && now >= self.agy_next && self.agy_exe.is_some()
    }
    pub fn agy_yield(&mut self, now: i64, wait: i64) -> bool {
        if self.agy_urgent {
            return false;
        }
        let since = *self.agy_yield_since.get_or_insert(now);
        if now - since >= AGY_YIELD_CAP_MS {
            return false;
        }
        self.agy_next = self.agy_next.max((now + wait).min(since + AGY_YIELD_CAP_MS));
        true
    }
    pub fn want_agy_now(&mut self, now: i64) {
        self.agy_next = self.agy_next.min((self.agy_last_start + MIN_GAP_MS).max(now));
    }
    pub fn agy_account_changed(&mut self, now: i64) {
        self.agy_urgent = true;
        self.agy_failures = 0;
        self.agy_next = self.agy_next.min(now);
    }

    pub fn poll(&mut self, now: i64, claude_key: Option<String>, claude_gen: u64, codex_gen: u64, google_gen: u64) -> Vec<ProbeResult> {
        if !self.claude_running && now >= self.claude_next {
            let home = self.home.clone();
            if let Some(exe) = current_exe(&mut self.claude_exe, || find_claude(&home)) {
                self.claude_running = true;
                self.claude_last_start = now;
                let (tx, active, dir) = (self.tx.clone(), self.active_jobs.clone(), self.work_dir.clone());
                std::thread::spawn(move || {
                    let run_job = Job::new().map(Arc::new);
                    if let Some(j) = &run_job {
                        if !active.register(j.clone()) {
                            return;
                        }
                    } else if cfg!(windows) {
                        let _ = tx.send(ProbeResult::Claude { gen: claude_gen, account_key: claude_key, finished_ms: crate::time::now_ms(), output: Err("Job Object 생성 실패".into()) });
                        return;
                    }
                    let mut cmd = claude_command(&exe);
                    if let Some(d) = dir {
                        cmd.current_dir(d);
                    }
                    let output = run_with_timeout(cmd, CLAUDE_TIMEOUT, run_job.as_deref());
                    if let Some(j) = &run_job {
                        active.remove(j);
                    }
                    let _ = tx.send(ProbeResult::Claude { gen: claude_gen, account_key: claude_key, finished_ms: crate::time::now_ms(), output });
                });
                self.claude_next = now + CLAUDE_EVERY_MS;
            } else {
                self.claude_next = now + MISSING_EXE_RETRY_MS;
            }
        }
        if !self.codex_running && now >= self.codex_next {
            let home = self.home.clone();
            if let Some(exe) = current_exe(&mut self.codex_exe, || find_codex(&home)) {
                self.codex_running = true;
                self.codex_last_start = now;
                let (tx, active, dir) = (self.tx.clone(), self.active_jobs.clone(), self.work_dir.clone());
                std::thread::spawn(move || {
                    let run_job = Job::new().map(Arc::new);
                    if let Some(j) = &run_job {
                        if !active.register(j.clone()) {
                            return;
                        }
                    } else if cfg!(windows) {
                        let _ = tx.send(ProbeResult::Codex { gen: codex_gen, finished_ms: crate::time::now_ms(), output: Err("Job Object 생성 실패".into()) });
                        return;
                    }
                    let output = codex_read(&exe, run_job.as_deref(), dir.as_deref());
                    if let Some(j) = &run_job {
                        active.remove(j);
                    }
                    let _ = tx.send(ProbeResult::Codex { gen: codex_gen, finished_ms: crate::time::now_ms(), output });
                });
                self.codex_next = now + CODEX_EVERY_MS;
            } else {
                self.codex_next = now + MISSING_EXE_RETRY_MS;
            }
        }
        if !self.agy_running && now >= self.agy_next {
            let home = self.home.clone();
            if let Some(exe) = current_exe(&mut self.agy_exe, || find_agy(&home)) {
                self.agy_running = true;
                self.agy_last_start = now;
                self.agy_yield_since = None;
                self.agy_urgent = false;
                let (tx, active, dir) = (self.tx.clone(), self.active_jobs.clone(), self.work_dir.clone());
                std::thread::spawn(move || {
                    let run_job = Job::new().map(Arc::new);
                    if let Some(j) = &run_job {
                        if !active.register(j.clone()) {
                            return;
                        }
                    } else if cfg!(windows) {
                        let _ = tx.send(ProbeResult::Agy { gen: google_gen, started_ms: crate::time::now_ms(), finished_ms: crate::time::now_ms(), output: Err("Job Object 생성 실패".into()) });
                        return;
                    }
                    let started_ms = crate::time::now_ms();
                    let output = agy_read(&exe, dir.as_deref(), run_job.as_deref());
                    if let Some(j) = &run_job {
                        active.remove(j);
                    }
                    let _ = tx.send(ProbeResult::Agy { gen: google_gen, started_ms, finished_ms: crate::time::now_ms(), output });
                });
                self.agy_next = now + AGY_EVERY_MS;
            } else {
                self.agy_next = now + MISSING_EXE_RETRY_MS;
            }
        }
        let mut done = Vec::new();
        while let Ok(r) = self.rx.try_recv() {
            match &r {
                ProbeResult::Claude { output, .. } => {
                    self.claude_running = false;
                    if output.is_err() {
                        self.claude_failures += 1;
                        let back = BACKOFF_MS[(self.claude_failures as usize - 1).min(BACKOFF_MS.len() - 1)];
                        self.claude_next = now + back;
                    }
                }
                ProbeResult::Codex { output, .. } => {
                    self.codex_running = false;
                    if output.is_err() {
                        self.codex_failures += 1;
                        let back = BACKOFF_MS[(self.codex_failures as usize - 1).min(BACKOFF_MS.len() - 1)];
                        self.codex_next = now + back;
                    }
                }
                ProbeResult::Agy { output, .. } => {
                    self.agy_running = false;
                    if output.is_err() && !self.agy_urgent {
                        self.agy_failures += 1;
                        let back = BACKOFF_MS[(self.agy_failures as usize - 1).min(BACKOFF_MS.len() - 1)];
                        self.agy_next = now + back;
                    }
                }
            }
            done.push(r);
        }
        done
    }

    pub fn note_success(&mut self, v: Vendor) {
        match v {
            Vendor::Claude => self.claude_failures = 0,
            Vendor::Openai => self.codex_failures = 0,
            Vendor::Google => self.agy_failures = 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_read_gives_way_at_most_the_cap_and_not_right_after_a_switch() {
        let mut p = Probes::new(&std::env::temp_dir().join("relay-no-such-home"), 0, None);
        let t = 10_000_000;
        p.agy_next = t;
        assert!(p.agy_yield(t, 120_000));
        assert_eq!(p.agy_next, t + 120_000);
        assert!(p.agy_yield(t + 120_000, 120_000));
        assert!(p.agy_yield(t + AGY_YIELD_CAP_MS - 60_000, 120_000));
        assert_eq!(p.agy_next, t + AGY_YIELD_CAP_MS, "the last wait is cut at the cap");
        assert!(!p.agy_yield(t + AGY_YIELD_CAP_MS, 120_000), "past the cap the read runs anyway");
        let mut p = Probes::new(&std::env::temp_dir().join("relay-no-such-home"), 0, None);
        p.agy_next = t + 20 * 60_000;
        p.agy_failures = 3;
        p.agy_account_changed(t);
        assert_eq!(p.agy_next, t);
        assert_eq!(p.agy_failures, 0);
        assert!(!p.agy_yield(t, 120_000));
    }

    #[test]
    fn missing_exe_is_looked_up_again() {
        let dir = std::env::temp_dir().join(format!("relay-exe-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let exe = dir.join("codex.exe");
        let _ = std::fs::remove_file(&exe);
        let mut slot = None;
        assert_eq!(current_exe(&mut slot, || exe.is_file().then(|| exe.clone())), None);
        std::fs::write(&exe, b"").unwrap();
        assert_eq!(current_exe(&mut slot, || exe.is_file().then(|| exe.clone())), Some(exe.clone()));
        std::fs::remove_file(&exe).unwrap();
        let moved = dir.join("new.exe");
        std::fs::write(&moved, b"").unwrap();
        assert_eq!(current_exe(&mut slot, || Some(moved.clone())), Some(moved.clone()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn timeout_kills_the_process() {
        let mut cmd = Command::new("ping");
        cmd.args(["-n", "30", "127.0.0.1"]);
        let start = Instant::now();
        let r = run_with_timeout(cmd, Duration::from_millis(800), Job::new().as_ref());
        assert_eq!(r, Err("시간 초과".to_string()));
        assert!(start.elapsed() < Duration::from_secs(6));
    }

    #[cfg(windows)]
    #[test]
    fn captures_stdout() {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "echo Current session: 5% used"]);
        let out = run_with_timeout(cmd, Duration::from_secs(20), Job::new().as_ref()).unwrap();
        assert!(out.contains("5% used"));
    }

    #[cfg(windows)]
    #[test]
    fn own_job_ends_leftover_children() {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "start /B ping -n 30 127.0.0.1 >NUL & echo done"]);
        let start = Instant::now();
        let job = Job::new();
        let out = run_in(cmd, Duration::from_secs(20), job.as_ref(), true).unwrap();
        assert!(out.contains("done"));
        assert!(start.elapsed() < Duration::from_secs(12), "did not wait for the 30 s child: {:?}", start.elapsed());
    }

    #[test]
    fn missing_program_is_an_error_not_a_panic() {
        let r = run_with_timeout(Command::new("relay-no-such-program-xyz"), Duration::from_secs(2), None);
        assert!(r.is_err());
        let r = codex_read(Path::new("relay-no-such-program-xyz"), None, None);
        assert!(r.is_err());
    }

    #[test]
    fn version_sorting() {
        assert!(version_key("2.1.219") > version_key("2.1.9"));
    }
}
