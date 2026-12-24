//! Is a recorded process still the same process?
//!
//! Windows reuses PIDs, so a live PID only counts when that process was created no later
//! than the record says the run started. A newer process wearing an old PID is a stranger.
//!
//! Performance (2026-12-02):
//! `SystemProbe::snapshot()` captures the entire process table in ONE
//! `NtQuerySystemInformation(SystemProcessInformation)` syscall (~0.8 ms with a reused buffer),
//! replacing 2–3 `CreateToolhelp32Snapshot` calls (~21 ms each) and dozens of per-PID
//! `OpenProcess`/`GetProcessTimes` syscalls every tick.

use std::cell::RefCell;
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Proc {
    Alive { created_ms: i64 },
    Dead,
    /// Exists but cannot be inspected (another user, protected process).
    Unknown,
}

/// Process-level liveness and instance generation for a desktop app (e.g. `Antigravity.exe`).
/// `(pid, created_ms)` tracks the oldest live process matching the app so crash+restart between
/// ticks is distinguishable from the previous running generation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppLiveness {
    Running { pid: u32, created_ms: i64 },
    Dead,
}

pub trait ProcessProbe {
    fn probe(&self, pid: u32) -> Proc;
    /// Whether any Codex program (`codex.exe`, the desktop app's `Codex.exe`) is running, not
    /// counting Relay's own usage probes. None when it cannot be told.
    fn codex_running(&self) -> Option<bool> {
        None
    }
    /// Whether the Antigravity desktop app (`Antigravity.exe`, excluding Relay's own probe children)
    /// is running, along with its oldest process `(pid, created_ms)` generation.
    fn antigravity_app(&self) -> Option<AppLiveness> {
        None
    }
    /// Parent of every running process (pid → parent pid). Empty when it cannot be read.
    fn parents(&self) -> HashMap<u32, u32> {
        HashMap::new()
    }
    /// Whether a program with this file name runs that Relay did not start itself.
    fn others_running(&self, _exe: &str) -> Option<bool> {
        None
    }
    /// Optional single-syscall point-in-time snapshot reused across all scanners in one engine tick.
    fn snapshot(&self) -> Option<ProcessSnapshot> {
        None
    }
}

/// One tick's process table: O(1) liveness, parent map, and executable presence without extra syscalls.
#[derive(Debug, Default)]
pub struct ProcessSnapshot {
    /// pid → (parent_pid, created_ms)
    procs: HashMap<u32, (u32, i64)>,
    codex_running: bool,
    agy_running: bool,
    /// Oldest non-child `Antigravity.exe` `(pid, created_ms)`.
    antigravity_root: Option<(u32, i64)>,
}

impl ProcessProbe for ProcessSnapshot {
    fn probe(&self, pid: u32) -> Proc {
        if pid == 0 {
            return Proc::Dead;
        }
        match self.procs.get(&pid) {
            Some(&(_, created_ms)) if created_ms > 0 => Proc::Alive { created_ms },
            Some(_) => Proc::Unknown,
            None => Proc::Dead,
        }
    }
    fn codex_running(&self) -> Option<bool> {
        Some(self.codex_running)
    }
    fn antigravity_app(&self) -> Option<AppLiveness> {
        Some(match self.antigravity_root {
            Some((pid, created_ms)) => AppLiveness::Running { pid, created_ms },
            None => AppLiveness::Dead,
        })
    }
    fn parents(&self) -> HashMap<u32, u32> {
        self.procs.iter().map(|(&pid, &(ppid, _))| (pid, ppid)).collect()
    }
    fn others_running(&self, exe: &str) -> Option<bool> {
        if exe.eq_ignore_ascii_case("codex.exe") {
            Some(self.codex_running)
        } else if exe.eq_ignore_ascii_case("agy.exe") {
            Some(self.agy_running)
        } else if exe.eq_ignore_ascii_case("antigravity.exe") {
            Some(self.antigravity_root.is_some())
        } else {
            None
        }
    }
}

/// Per-tick lazy wrapper: single-PID checks use fast `OpenProcess` (~12 µs each) until a bulk
/// query (`codex_running`, `parents`, `others_running`) actually needs the system process table,
/// at which point ONE `NtQuerySystemInformation` snapshot is captured and shared for the rest of
/// the tick. Saves ~5 ms on every tick that needs no bulk process scan.
pub struct TickProbe<'a> {
    inner: &'a dyn ProcessProbe,
    snap: RefCell<Option<Option<ProcessSnapshot>>>,
}

impl<'a> TickProbe<'a> {
    pub fn new(inner: &'a dyn ProcessProbe) -> Self {
        Self { inner, snap: RefCell::new(None) }
    }

    fn with_snap<R>(&self, f: impl FnOnce(&ProcessSnapshot) -> R) -> Option<R> {
        let mut slot = self.snap.borrow_mut();
        if slot.is_none() {
            *slot = Some(self.inner.snapshot());
        }
        slot.as_ref().and_then(|o| o.as_ref()).map(f)
    }
}

impl ProcessProbe for TickProbe<'_> {
    fn probe(&self, pid: u32) -> Proc {
        if let Some(Some(s)) = self.snap.borrow().as_ref() {
            return s.probe(pid);
        }
        self.inner.probe(pid)
    }
    fn codex_running(&self) -> Option<bool> {
        self.with_snap(|s| s.codex_running()).flatten().or_else(|| self.inner.codex_running())
    }
    fn antigravity_app(&self) -> Option<AppLiveness> {
        self.with_snap(|s| s.antigravity_app()).flatten().or_else(|| self.inner.antigravity_app())
    }
    fn parents(&self) -> HashMap<u32, u32> {
        self.with_snap(|s| s.parents()).unwrap_or_else(|| self.inner.parents())
    }
    fn others_running(&self, exe: &str) -> Option<bool> {
        self.with_snap(|s| s.others_running(exe)).flatten().or_else(|| self.inner.others_running(exe))
    }
}

/// The first of `owners` found walking up from `pid` through its parents (the pid itself first).
/// A parent pid that was reused by a newer process can only lead to a wrong owner if that newer
/// process is itself an owner; the walk stops at 16 steps and at loops.
pub fn owner_of(parents: &HashMap<u32, u32>, pid: u32, owners: &HashMap<u32, String>) -> Option<String> {
    let mut cur = pid;
    for _ in 0..16 {
        if let Some(o) = owners.get(&cur) {
            return Some(o.clone());
        }
        match parents.get(&cur) {
            Some(&p) if p != 0 && p != cur => cur = p,
            _ => return None,
        }
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Liveness {
    Alive,
    Dead,
    Unknown,
}

/// Launch order slack: a child is created a little after the record's start stamp is taken.
pub const LAUNCH_SLACK_MS: i64 = 90_000;

/// Alive when any recorded pid is alive and was created at or before `started_ms + slack`.
pub fn run_liveness(probe: &dyn ProcessProbe, pids: &[u32], started_ms: Option<i64>) -> Liveness {
    let mut unknown = pids.is_empty();
    for &pid in pids {
        if pid == 0 {
            continue;
        }
        match probe.probe(pid) {
            Proc::Alive { created_ms } => match started_ms {
                Some(start) if created_ms > start + LAUNCH_SLACK_MS => {} // reused pid
                _ => return Liveness::Alive,
            },
            Proc::Unknown => unknown = true,
            Proc::Dead => {}
        }
    }
    if unknown { Liveness::Unknown } else { Liveness::Dead }
}

/// For records that store the exact process creation time (Claude session files): the pid is
/// the same process only if its creation time matches within `tolerance_ms`.
pub fn same_process(probe: &dyn ProcessProbe, pid: u32, created_ms: i64, tolerance_ms: i64) -> Liveness {
    match probe.probe(pid) {
        Proc::Alive { created_ms: actual } if (actual - created_ms).abs() <= tolerance_ms => Liveness::Alive,
        Proc::Alive { .. } | Proc::Dead => Liveness::Dead,
        Proc::Unknown => Liveness::Unknown,
    }
}

pub struct SystemProbe;

#[cfg(windows)]
mod nt {
    use super::ProcessSnapshot;
    use std::cell::RefCell;
    use std::collections::HashMap;

    const SYSTEM_PROCESS_INFORMATION: u32 = 5;
    const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004u32 as i32;

    #[inline]
    fn eq_utf16_ascii_ci(slice: &[u16], ascii_lower: &[u8]) -> bool {
        if slice.len() != ascii_lower.len() {
            return false;
        }
        slice.iter().zip(ascii_lower.iter()).all(|(&u, &b)| u < 128 && (u as u8).to_ascii_lowercase() == b)
    }

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    /// Leading prefix of `SYSTEM_PROCESS_INFORMATION` on 64-bit Windows.
    #[repr(C)]
    struct SystemProcessInfoHead {
        next_entry_offset: u32,
        number_of_threads: u32,
        working_set_private_size: i64,
        hard_fault_count: u32,
        number_of_threads_high_watermark: u32,
        cycle_time: u64,
        create_time: i64,
        user_time: i64,
        kernel_time: i64,
        image_name: UnicodeString,
        base_priority: i32,
        unique_process_id: usize,
        inherited_from_unique_process_id: usize,
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQuerySystemInformation(
            system_information_class: u32,
            system_information: *mut core::ffi::c_void,
            system_information_length: u32,
            return_length: *mut u32,
        ) -> i32;
    }

    thread_local! {
        // 8-byte aligned buffer required by SYSTEM_PROCESS_INFORMATION on 64-bit Windows (P1-02).
        static BUF: RefCell<Vec<u64>> = RefCell::new(Vec::with_capacity(64 * 1024));
    }

    /// Captures all processes, parent PIDs, creation times, and image names in one syscall.
    pub fn capture_snapshot() -> Option<ProcessSnapshot> {
        let me = std::process::id();
        BUF.with(|cell| {
            let mut buf = cell.borrow_mut();
            if buf.len() < 64 * 1024 {
                buf.resize(64 * 1024, 0);
            }
            let mut ret_len: u32 = 0;
            for _ in 0..4 {
                let byte_len = buf.len() * std::mem::size_of::<u64>();
                let status = unsafe {
                    NtQuerySystemInformation(
                        SYSTEM_PROCESS_INFORMATION,
                        buf.as_mut_ptr().cast(),
                        byte_len as u32,
                        &mut ret_len,
                    )
                };
                if status == STATUS_INFO_LENGTH_MISMATCH {
                    let want_bytes = (ret_len as usize).saturating_add(128 * 1024).max(byte_len * 2);
                    if want_bytes > 64 * 1024 * 1024 {
                        return None;
                    }
                    buf.resize(want_bytes.div_ceil(8), 0);
                    continue;
                }
                if status < 0 {
                    return None;
                }
                let head_sz = std::mem::size_of::<SystemProcessInfoHead>();
                let valid_len = (ret_len as usize).min(byte_len);
                if valid_len < head_sz {
                    return None;
                }
                let mut procs = HashMap::with_capacity(384);
                let mut codex_running = false;
                let mut agy_running = false;
                let mut antigravity_root: Option<(u32, i64)> = None;
                let mut off = 0usize;
                let raw_ptr = buf.as_ptr() as *const u8;
                let base = raw_ptr as usize;
                let end = base + valid_len;
                loop {
                    if !off.is_multiple_of(8) || off + head_sz > valid_len {
                        return None;
                    }
                    // SAFETY: `off + head_sz <= valid_len <= byte_len`; `read_unaligned` avoids any alignment UB.
                    let entry = unsafe { std::ptr::read_unaligned(raw_ptr.add(off) as *const SystemProcessInfoHead) };
                    let pid = entry.unique_process_id as u32;
                    let ppid = entry.inherited_from_unique_process_id as u32;
                    let created_ms = if entry.create_time > 0 {
                        crate::time::filetime_to_ms(entry.create_time as u64)
                    } else {
                        0
                    };
                    if pid != 0 {
                        procs.insert(pid, (ppid, created_ms));
                    }
                    if ppid != me && !entry.image_name.buffer.is_null() && entry.image_name.length >= 2 && entry.image_name.length.is_multiple_of(2) {
                        let units = (entry.image_name.length / 2) as usize;
                        let ptr = entry.image_name.buffer as usize;
                        let bytes = units.saturating_mul(2);
                        if ptr.is_multiple_of(2) && ptr >= base && ptr.saturating_add(bytes) <= end {
                            // SAFETY: `ptr` is 2-byte aligned and fully inside `[base, end)`.
                            let slice = unsafe { std::slice::from_raw_parts(entry.image_name.buffer, units) };
                            if !codex_running && eq_utf16_ascii_ci(slice, b"codex.exe") {
                                codex_running = true;
                            } else if !agy_running && eq_utf16_ascii_ci(slice, b"agy.exe") {
                                agy_running = true;
                            } else if eq_utf16_ascii_ci(slice, b"antigravity.exe") {
                                // Track the oldest Antigravity.exe (Electron browser main process) so
                                // process restarts advance the generation timestamp.
                                let replace = match antigravity_root {
                                    None => true,
                                    Some((_, cur_ms)) if created_ms > 0 && (cur_ms <= 0 || created_ms < cur_ms) => true,
                                    Some((cur_pid, cur_ms)) if created_ms == cur_ms && pid < cur_pid => true,
                                    _ => false,
                                };
                                if replace {
                                    antigravity_root = Some((pid, created_ms));
                                }
                            }
                        }
                    }
                    if entry.next_entry_offset == 0 {
                        break;
                    }
                    let step = entry.next_entry_offset as usize;
                    if step < head_sz || !step.is_multiple_of(8) {
                        return None;
                    }
                    let next = off.saturating_add(step);
                    if next <= off || next >= valid_len {
                        return None;
                    }
                    off = next;
                }
                return Some(ProcessSnapshot { procs, codex_running, agy_running, antigravity_root });
            }
            None
        })
    }
}

#[cfg(windows)]
impl ProcessProbe for SystemProbe {
    fn probe(&self, pid: u32) -> Proc {
        use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, FILETIME, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        if pid == 0 {
            return Proc::Dead;
        }
        // SAFETY: plain Win32 calls on a handle we open and close here.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return if GetLastError() == ERROR_ACCESS_DENIED { Proc::Unknown } else { Proc::Dead };
            }
            let mut code: u32 = 0;
            let got_code = GetExitCodeProcess(handle, &mut code);
            let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
            let got_times = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user);
            CloseHandle(handle);
            if got_code == 0 {
                return Proc::Unknown;
            }
            if code != STILL_ACTIVE as u32 {
                return Proc::Dead;
            }
            if got_times == 0 {
                return Proc::Unknown;
            }
            let ticks = ((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64;
            Proc::Alive { created_ms: crate::time::filetime_to_ms(ticks) }
        }
    }
    fn codex_running(&self) -> Option<bool> {
        nt::capture_snapshot().and_then(|s| s.codex_running()).or_else(|| named_running("codex.exe"))
    }
    fn antigravity_app(&self) -> Option<AppLiveness> {
        nt::capture_snapshot().and_then(|s| s.antigravity_app()).or_else(|| {
            named_running("Antigravity.exe").map(|alive| {
                if alive {
                    AppLiveness::Running { pid: 0, created_ms: 0 }
                } else {
                    AppLiveness::Dead
                }
            })
        })
    }
    fn parents(&self) -> HashMap<u32, u32> {
        nt::capture_snapshot().map(|s| s.parents()).unwrap_or_else(process_parents)
    }
    fn others_running(&self, exe: &str) -> Option<bool> {
        nt::capture_snapshot().and_then(|s| s.others_running(exe)).or_else(|| named_running(exe))
    }
    fn snapshot(&self) -> Option<ProcessSnapshot> {
        nt::capture_snapshot()
    }
}

#[cfg(windows)]
fn process_parents() -> HashMap<u32, u32> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    let mut out = HashMap::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return out;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snap, &mut e);
        while ok != 0 {
            out.insert(e.th32ProcessID, e.th32ParentProcessID);
            ok = Process32NextW(snap, &mut e);
        }
        CloseHandle(snap);
    }
    out
}

/// Any process with this file name (case-insensitive) that is not a direct child of Relay.
#[cfg(windows)]
fn named_running(exe: &str) -> Option<bool> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    let me = std::process::id();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = false;
        let mut ok = Process32FirstW(snap, &mut e);
        while ok != 0 {
            let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
            let name = String::from_utf16_lossy(&e.szExeFile[..len]);
            if name.eq_ignore_ascii_case(exe) && e.th32ParentProcessID != me {
                found = true;
                break;
            }
            ok = Process32NextW(snap, &mut e);
        }
        CloseHandle(snap);
        Some(found)
    }
}

#[cfg(not(windows))]
impl ProcessProbe for SystemProbe {
    fn probe(&self, _pid: u32) -> Proc {
        Proc::Unknown
    }
}

/// Test double: pids map to a fixed answer, everything else is dead.
#[derive(Default)]
pub struct FakeProbe {
    pub procs: HashMap<u32, Proc>,
    pub codex: Option<bool>,
    pub antigravity: Option<AppLiveness>,
    pub parents: HashMap<u32, u32>,
}

impl FakeProbe {
    pub fn with(mut self, pid: u32, p: Proc) -> Self {
        self.procs.insert(pid, p);
        self
    }
}

impl ProcessProbe for FakeProbe {
    fn probe(&self, pid: u32) -> Proc {
        self.procs.get(&pid).copied().unwrap_or(Proc::Dead)
    }
    fn codex_running(&self) -> Option<bool> {
        self.codex
    }
    fn antigravity_app(&self) -> Option<AppLiveness> {
        self.antigravity
    }
    fn parents(&self) -> HashMap<u32, u32> {
        self.parents.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alive_pid_created_before_start_counts() {
        let p = FakeProbe::default().with(10, Proc::Alive { created_ms: 1_000 });
        assert_eq!(run_liveness(&p, &[10], Some(2_000)), Liveness::Alive);
    }

    #[test]
    fn reused_pid_created_after_start_is_dead() {
        let p = FakeProbe::default().with(10, Proc::Alive { created_ms: 10_000_000 });
        assert_eq!(run_liveness(&p, &[10], Some(1_000)), Liveness::Dead);
    }

    #[test]
    fn child_created_shortly_after_start_is_alive() {
        let p = FakeProbe::default().with(11, Proc::Alive { created_ms: 1_000 + 5_000 });
        assert_eq!(run_liveness(&p, &[10, 11], Some(1_000)), Liveness::Alive);
    }

    #[test]
    fn all_dead_is_dead_and_unknown_wins_over_dead() {
        let p = FakeProbe::default().with(12, Proc::Unknown);
        assert_eq!(run_liveness(&p, &[10, 11], Some(1_000)), Liveness::Dead);
        assert_eq!(run_liveness(&p, &[10, 12], Some(1_000)), Liveness::Unknown);
        assert_eq!(run_liveness(&p, &[], Some(1_000)), Liveness::Unknown);
    }

    #[test]
    fn exact_creation_time_match() {
        let p = FakeProbe::default().with(20, Proc::Alive { created_ms: 5_000 });
        assert_eq!(same_process(&p, 20, 5_400, 1_000), Liveness::Alive);
        assert_eq!(same_process(&p, 20, 9_000, 1_000), Liveness::Dead);
        assert_eq!(same_process(&p, 21, 5_000, 1_000), Liveness::Dead);
    }

    #[cfg(windows)]
    #[test]
    fn system_probe_sees_this_process() {
        let me = std::process::id();
        let direct = match SystemProbe.probe(me) {
            Proc::Alive { created_ms } => {
                assert!(created_ms > 0 && created_ms <= crate::time::now_ms());
                created_ms
            }
            other => panic!("own process should be alive, got {other:?}"),
        };
        assert_eq!(SystemProbe.probe(0), Proc::Dead);
        assert!(SystemProbe.codex_running().is_some());

        // Single-syscall NtQuerySystemInformation snapshot must match direct GetProcessTimes.
        let snap = SystemProbe.snapshot().expect("NtQuerySystemInformation snapshot");
        match snap.probe(me) {
            Proc::Alive { created_ms } => assert!((created_ms - direct).abs() <= 5, "snap={created_ms} direct={direct}"),
            other => panic!("snapshot missed own process: {other:?}"),
        }
        assert!(snap.parents().contains_key(&me));
    }
}
