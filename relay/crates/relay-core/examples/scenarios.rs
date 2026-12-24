//! Requirement 8 ("모든 상황을 견딘다") replayed against the real core: a fake home folder,
//! real processes that are started and killed, real record files that are cut or damaged.
//! The clock and sleep cases feed shifted wall times to `tick`; the system clock is not touched.
//! `bash scripts/cargo.sh run -q -p relay-core --example scenarios -- <empty folder>`
use relay_core::claude::project_dir_name;
use relay_core::engine::{Engine, Paths};
use relay_core::probe::{Proc, ProcessProbe, SystemProbe};
use relay_core::state::*;
use relay_core::text::short_hash;
use relay_core::time::now_ms;
use serde_json::json;
use std::path::PathBuf;
use std::process::{Child, Command};

fn iso(ms: i64) -> String {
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

struct Fx {
    home: PathBuf,
    kids: Vec<Child>,
    fails: usize,
}

impl Fx {
    fn write(&self, rel: &str, body: &str) {
        let p = self.home.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
    }
    fn append(&self, rel: &str, body: &str) {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().append(true).open(self.home.join(rel)).unwrap();
        f.write_all(body.as_bytes()).unwrap();
    }
    fn engine(&self) -> Engine {
        Engine::new(Paths { home: self.home.clone(), harness_root: self.home.join(".ai-harness"), data_dir: self.home.join("relay-data") }, false)
    }
    /// A real process standing in for an agent or worker: (pid, creation time).
    fn spawn(&mut self) -> (u32, i64) {
        let c = Command::new("ping").args(["-n", "900", "127.0.0.1"]).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().expect("ping");
        let pid = c.id();
        self.kids.push(c);
        std::thread::sleep(std::time::Duration::from_millis(200));
        match SystemProbe.probe(pid) {
            Proc::Alive { created_ms } => (pid, created_ms),
            p => panic!("spawned process not visible: {p:?}"),
        }
    }
    fn kill(&mut self, pid: u32) {
        if let Some(c) = self.kids.iter_mut().find(|c| c.id() == pid) {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
    fn check(&mut self, name: &str, ok: bool, seen: String) {
        println!("{} {name} — {seen}", if ok { "PASS" } else { "FAIL" });
        if !ok {
            self.fails += 1;
        }
    }

    /// `~/.claude/sessions/<pid>.json` plus an empty transcript; returns the transcript path.
    fn claude_session(&self, sid: &str, pid: u32, created_ms: i64, status: &str, at: i64) -> String {
        let cwd = format!("C:\\work\\{sid}");
        let filetime = ((created_ms + 11_644_473_600_000) * 10_000).to_string();
        self.write(&format!(".claude/sessions/{pid}.json"), &json!({"pid": pid, "sessionId": sid, "cwd": cwd, "startedAt": at - 60_000, "procStart": filetime, "status": status, "updatedAt": at, "name": sid}).to_string());
        let rel = format!(".claude/projects/{}/{sid}.jsonl", project_dir_name(&cwd));
        self.write(&rel, "");
        rel
    }
    fn detach_run(&self, run: &str, pid: u32, started: i64, err: &str) -> String {
        let rel = format!(".ai-harness/state/detach/ds-worker/{run}");
        self.write(&format!("{rel}/cmd.json"), &json!({"argv": ["python", "ds_worker.py", "--model", "flash", "--cwd", "C:\\work\\w"], "waiter_pid": pid}).to_string());
        self.write(&format!("{rel}/status.json"), &json!({"runner_pid": pid, "child_pid": pid, "state": "running", "started_at": iso(started)}).to_string());
        self.write(&format!("{rel}/err.log"), err);
        self.write(&format!("{rel}/out.log"), "");
        rel
    }
    fn operation(&self, op: &str, pid: u32, created: i64, heartbeat: i64) -> String {
        let rel = format!(".ai-harness/operations/{op}");
        self.write(&format!("{rel}/operation.json"), &json!({"operation_id": op, "created_at": iso(created), "workdir": "C:\\work\\op", "goal": op}).to_string());
        self.write(&format!("{rel}/native/launcher-out.txt.status.json"), &json!({"state": "running", "heartbeat": iso(heartbeat), "supervisor_pid": pid}).to_string());
        self.write(&format!("{rel}/native/launcher-out.txt"), "");
        rel
    }
}

fn agent_line(at: i64, id: &str) -> String {
    json!({"type": "assistant", "timestamp": iso(at), "message": {"model": "claude-opus-5-5", "content": [{"type": "tool_use", "id": id, "name": "Agent", "input": {"subagent_type": "general-purpose", "description": id}}]}}).to_string() + "\n"
}

fn lead<'a>(s: &'a RelayState, id: &str) -> Option<&'a Lead> {
    s.leads.iter().find(|l| l.id == id)
}
fn disp<'a>(s: &'a RelayState, id_part: &str) -> Option<&'a Dispatch> {
    s.dispatches.iter().find(|d| d.id.contains(id_part))
}
fn lead_seen(s: &RelayState, id: &str) -> String {
    lead(s, id).map(|l| format!("{:?} {:?}", l.state, l.stop)).unwrap_or_else(|| "목록에 없음".into())
}
fn disp_seen(s: &RelayState, id: &str) -> String {
    disp(s, id).map(|d| format!("{:?} {:?}", d.state, d.reason)).unwrap_or_else(|| "목록에 없음".into())
}
fn not_working(s: &RelayState, id: &str) -> bool {
    lead(s, id).map(|l| !matches!(l.state, LeadState::Working | LeadState::NeedsInput)).unwrap_or(true)
}
fn not_running(s: &RelayState, id: &str) -> bool {
    disp(s, id).map(|d| d.state != DispatchState::Running).unwrap_or(true)
}

/// The core and the last state it sent: `tick` returns nothing when nothing changed.
struct Run {
    e: Engine,
    last: Option<RelayState>,
}

impl Run {
    fn new(e: Engine) -> Self {
        Run { e, last: None }
    }
    fn state(&mut self, wall: i64) -> RelayState {
        if let Some(s) = self.e.tick(wall, &SystemProbe) {
            self.last = Some(s);
        }
        self.last.clone().expect("first tick always sends a state")
    }
}

impl Drop for Fx {
    fn drop(&mut self) {
        for c in self.kids.iter_mut() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

fn main() {
    let root = PathBuf::from(std::env::args().nth(1).expect("empty folder for the fake home"));
    if root.exists() && std::fs::read_dir(&root).map(|mut d| d.next().is_some()).unwrap_or(false) {
        panic!("{} is not empty", root.display());
    }
    let mut fx = Fx { home: root, kids: Vec::new(), fails: 0 };
    let t0 = now_ms();
    let uuid = "uuid-scenario-a";
    fx.write(".claude.json", &json!({"oauthAccount": {"accountUuid": uuid, "displayName": "A", "organizationRateLimitTier": "default_claude_max_20x"}}).to_string());
    fx.write(".codex/auth.json", "first login");
    fx.write("relay-data/usage-cache.json", &json!({"version": 1, "vendors": {"claude": {"key": short_hash(uuid), "label": "Max 20x · A", "observed_at": t0 - 60_000, "windows": [{"label": "5시간", "used": 40.0, "reached": false, "reset_text": null, "resets_at": null}, {"label": "주간", "used": 70.0, "reached": false, "reset_text": null, "resets_at": null}]}}}).to_string());

    // 1. Limit ran out.
    let (pa, ca) = fx.spawn();
    let ta = fx.claude_session("quota-a", pa, ca, "busy", t0);
    fx.append(&ta, &agent_line(t0 - 5_000, "sub-a"));
    fx.append(&ta, &(json!({"type": "assistant", "timestamp": iso(t0 - 1_000), "isApiErrorMessage": true, "message": {"content": [{"type": "text", "text": format!("Claude AI usage limit reached|{}", (t0 + 3_600_000) / 1000)}]}}).to_string() + "\n"));
    let w1 = fx.detach_run("w1-quota", 999_991, t0 - 60_000, "error: 402 insufficient balance");
    fx.write(&format!("{w1}/exit.txt"), "1");
    let w2 = fx.detach_run("w2-failed", 999_992, t0 - 60_000, "panic: index out of range");
    fx.write(&format!("{w2}/exit.txt"), "1");
    // 2. Balance ran out mid-run, the worker moved on to the next account in the same run.
    let (p3, c3) = fx.spawn();
    let w3 = fx.detach_run("w3-next-account", p3, c3 - 1_000, "coral 1: 402 insufficient balance → river 1 로 넘어감\n");
    // 4. Crashes.
    let (pb, cb) = fx.spawn();
    let tb = fx.claude_session("crash-b", pb, cb, "busy", t0);
    fx.append(&tb, &agent_line(t0 - 2_000, "sub-b"));
    let (p4, c4) = fx.spawn();
    fx.detach_run("w4-crash", p4, c4 - 1_000, "");
    let me = std::process::id();
    let my_created = match SystemProbe.probe(me) { Proc::Alive { created_ms } => created_ms, _ => t0 };
    fx.claude_session("reused-c", me, my_created - 600_000, "busy", t0);
    fx.detach_run("w5-reused", me, t0 - 3_600_000, "");
    // 6. Live session whose files get damaged.
    let (pd, cd) = fx.spawn();
    let td = fx.claude_session("damaged-d", pd, cd, "busy", t0);

    let mut e = Run::new(fx.engine());
    let s = e.state(t0);
    let la = lead(&s, "quota-a");
    fx.check("1 한도 소진: Claude 세션은 멈춤(한도)", la.map(|l| l.state == LeadState::Stopped && matches!(l.stop, Some(StopReason::Quota { .. }))).unwrap_or(false), lead_seen(&s, "quota-a"));
    fx.check("1 한도 소진: 그 세션의 하위 에이전트는 한도로 멈춤", disp(&s, "sub-a").map(|d| d.state == DispatchState::QuotaStopped).unwrap_or(false), disp_seen(&s, "sub-a"));
    fx.check("1 한도 소진: 워커 종료코드 1 + 잔액 문구 = 한도·잔액 멈춤", disp(&s, "w1-quota").map(|d| d.state == DispatchState::QuotaStopped).unwrap_or(false), disp_seen(&s, "w1-quota"));
    fx.check("1 한도 소진과 실패 구분: 다른 오류는 실패", disp(&s, "w2-failed").map(|d| d.state == DispatchState::Failed).unwrap_or(false), disp_seen(&s, "w2-failed"));
    fx.check("2 다음 계정: 잔액 문구가 있어도 살아 있으면 도는 중", disp(&s, "w3-next").map(|d| d.state == DispatchState::Running).unwrap_or(false), disp_seen(&s, "w3-next"));
    fx.check("4 PID 재사용: 시작 시각이 다른 같은 PID 세션은 일하는 중 아님", not_working(&s, "reused-c"), lead_seen(&s, "reused-c"));
    fx.check("4 PID 재사용: 워커 기록보다 늦게 생긴 같은 PID 는 도는 중 아님", not_running(&s, "w5-reused"), disp_seen(&s, "w5-reused"));
    let cached = s.accounts.iter().find(|a| a.vendor == Vendor::Claude).map(|a| (a.source, a.windows.len())).unwrap();
    fx.check("5 재시작: 저장해 둔 사용량은 「지난 값」으로", cached.0 == UsageSource::Cached && cached.1 == 2, format!("{cached:?}"));

    // 2 (cont.) The run finishes on the next account.
    fx.kill(p3);
    fx.write(&format!("{w3}/exit.txt"), "0");
    // 4. Kill the session and the worker without any end record.
    fx.kill(pb);
    fx.kill(p4);
    // Worker records are read every 3 seconds.
    std::thread::sleep(std::time::Duration::from_millis(3_200));
    let t1 = now_ms();
    let s = e.state(t1);
    fx.check("2 다음 계정: 끝나면 완료", disp(&s, "w3-next").map(|d| d.state == DispatchState::Done).unwrap_or(false), disp_seen(&s, "w3-next"));
    fx.check("4 크래시: 세션 강제 종료 → 멈춤(사라짐)", lead(&s, "crash-b").map(|l| l.state == LeadState::Stopped && matches!(l.stop, Some(StopReason::Vanished))).unwrap_or(false), lead_seen(&s, "crash-b"));
    fx.check("4 크래시: 그 세션의 하위 에이전트 → 끊김", disp(&s, "sub-b").map(|d| d.state == DispatchState::Lost).unwrap_or(false), disp_seen(&s, "sub-b"));
    fx.check("4 크래시: 워커 강제 종료 → 끊김", disp(&s, "w4-crash").map(|d| d.state == DispatchState::Lost).unwrap_or(false), disp_seen(&s, "w4-crash"));

    // 3. Account switches.
    fx.write(".claude.json", &json!({"oauthAccount": {"accountUuid": "uuid-scenario-b", "displayName": "B", "organizationRateLimitTier": "default_claude_max_20x"}}).to_string());
    fx.write(".codex/auth.json", "second login, longer");
    let t2 = now_ms() + 4_000;
    let s = e.state(t2);
    let c = s.accounts.iter().find(|a| a.vendor == Vendor::Claude).unwrap();
    fx.check("3 계정 전환: Claude 옛 숫자 즉시 지움·확인 중", c.windows.is_empty() && c.source == UsageSource::Checking, format!("{:?} {} 칸", c.source, c.windows.len()));
    let o = s.accounts.iter().find(|a| a.vendor == Vendor::Openai).unwrap();
    fx.check("3 계정 전환: Codex 로그인 바뀜 → 확인 중", o.windows.is_empty() && o.source == UsageSource::Checking, format!("{:?}", o.source));
    e.state(t2 + 40_000);
    let shared = std::fs::read_to_string(fx.home.join(".ai-harness/state/relay/usage.json")).unwrap_or_default();
    let v: serde_json::Value = serde_json::from_str(&shared).unwrap_or_default();
    fx.check("3 계정 전환: 훅용 공유 사본에도 옛 계정 숫자 없음", v["vendors"]["claude"]["windows"].as_array().map(|a| a.is_empty()).unwrap_or(true), format!("claude={}", v["vendors"]["claude"]));

    // 6. Damaged records.
    let sess_d = format!(".claude/sessions/{pd}.json");
    let good = std::fs::read_to_string(fx.home.join(&sess_d)).unwrap();
    fx.write(&sess_d, &good[..good.len() / 2]);
    let full = agent_line(t0, "sub-d");
    let (a, b) = full.split_at(full.len() / 2);
    fx.append(&td, a);
    let t3 = now_ms() + 50_000;
    let s = e.state(t3);
    fx.check("6 손상: 쓰다 만 세션 파일 → 이전 정보 유지(일하는 중)", lead(&s, "damaged-d").map(|l| l.state == LeadState::Working).unwrap_or(false), lead_seen(&s, "damaged-d"));
    fx.append(&td, b);
    let s = e.state(t3 + 20_000);
    let subs = s.dispatches.iter().filter(|d| d.id.contains("sub-d")).count();
    fx.check("6 잘림: 반 줄 뒤 나머지 → 하위 에이전트 한 번만", subs == 1, format!("{subs}개"));
    fx.write(&td, &agent_line(t0, "d2"));
    let s = e.state(t3 + 40_000);
    let names: Vec<_> = s.dispatches.iter().filter(|d| d.id.starts_with("damaged-d:")).map(|d| d.id.rsplit(':').next().unwrap_or("").to_string()).collect();
    fx.check("6 잘림: 기록이 짧아지면 처음부터 다시 읽음", names == vec!["d2".to_string()], format!("{names:?}"));
    fx.write(&sess_d, &good);
    let (p6, c6) = fx.spawn();
    let w6 = fx.detach_run("w6-corrupt", p6, c6 - 1_000, "");
    fx.write(&format!("{w6}/status.json"), "{\"runner_pid\": 1");
    fx.kill(p6);
    let s = e.state(now_ms() + 100_000);
    fx.check("6 손상: 깨진 status.json + 죽은 프로세스 → 도는 중 아님", not_running(&s, "w6-corrupt"), disp_seen(&s, "w6-corrupt"));
    fx.write("relay-data/usage-cache.json", "{\"version\": 1, \"vendors\": {\"claude\": {\"key\": 5");
    let mut e2 = Run::new(fx.engine());
    let s = e2.state(now_ms() + 120_000);
    fx.check("6 손상: 깨진 사용량 기록 → 무시하고 숫자 없음", s.accounts.iter().all(|a| a.windows.is_empty()), "".into());
    drop(e2);

    // 5. Relay restarts: nothing it knew before may come back as running.
    drop(e);
    let mut e = Run::new(fx.engine());
    let s = e.state(now_ms() + 130_000);
    fx.check("5 재시작: 죽은 세션이 일하는 중으로 돌아오지 않음", not_working(&s, "crash-b"), lead_seen(&s, "crash-b"));
    fx.check("5 재시작: 죽은 워커가 도는 중으로 돌아오지 않음", not_running(&s, "w4-crash"), disp_seen(&s, "w4-crash"));
    fx.check("5 재시작: 살아 있는 세션은 다시 일하는 중", lead(&s, "damaged-d").map(|l| l.state == LeadState::Working).unwrap_or(false), lead_seen(&s, "damaged-d"));

    // 7. Clock set back an hour while a worker keeps writing heartbeats in the new time.
    let back = now_ms() - 3_600_000;
    fx.operation("op-hb-live", 4, back - 60_000, back);
    fx.operation("op-hb-dead", 999_993, now_ms() - 60_000, now_ms());
    let s = e.state(back);
    fx.check("7 시계 역행: 새 시각으로 심장박동 쓰는 워커는 도는 중", disp(&s, "op-hb-live").map(|d| d.state == DispatchState::Running).unwrap_or(false), disp_seen(&s, "op-hb-live"));
    fx.check("7 시계 역행: 옛 시각(미래로 보이는) 심장박동 + 죽은 프로세스 → 도는 중 아님", not_running(&s, "op-hb-dead"), disp_seen(&s, "op-hb-dead"));
    fx.check("7 시계 역행: 화면 시각은 뒤로 안 감", s.updated_at >= t0, format!("updated_at-t0={}ms", s.updated_at - t0));

    // 4. Codex has no PID in its records: a task left open by a Codex that is gone.
    let rel = ".codex/sessions/2099/01/01/rollout-codex-f.jsonl";
    let at = iso(now_ms());
    fx.write(rel, &[json!({"timestamp": at, "type": "session_meta", "payload": {"id": "codex-f", "cwd": "C:\\work\\codex-f"}}), json!({"timestamp": at, "type": "event_msg", "payload": {"type": "task_started"}})].iter().map(|l| l.to_string() + "
").collect::<String>());
    struct NoCodex;
    impl ProcessProbe for NoCodex {
        fn probe(&self, pid: u32) -> Proc {
            SystemProbe.probe(pid)
        }
        fn codex_running(&self) -> Option<bool> {
            Some(false)
        }
    }
    let mut ec = fx.engine();
    let wall = now_ms() + 140_000;
    let s = ec.tick(wall, &SystemProbe).expect("state");
    fx.check("4 Codex: 실제 PC(Codex 켜져 있음)에선 열린 작업 = 일하는 중", lead(&s, "codex-f").map(|l| l.state == LeadState::Working).unwrap_or(false), lead_seen(&s, "codex-f"));
    let s = ec.tick(wall + 6_000, &NoCodex).expect("state");
    fx.check("4 Codex: Codex 프로그램이 하나도 없으면 멈춤(흉내)", not_working(&s, "codex-f"), lead_seen(&s, "codex-f"));
    drop(ec);

    // 8. Sleep: the process dies while the PC sleeps; the first round after waking must say so.
    let mut e = Run::new(fx.engine());
    let (pe, ce) = fx.spawn();
    let te = fx.claude_session("sleep-e", pe, ce, "busy", now_ms());
    fx.append(&te, &agent_line(now_ms(), "sub-e"));
    let (p8, c8) = fx.spawn();
    fx.detach_run("w8-sleep", p8, c8 - 1_000, "");
    let ts = now_ms();
    let s = e.state(ts);
    fx.check("8 절전 전: 세션 일하는 중·워커 도는 중", lead(&s, "sleep-e").map(|l| l.state == LeadState::Working).unwrap_or(false) && disp(&s, "w8-sleep").map(|d| d.state == DispatchState::Running).unwrap_or(false), format!("{} / {}", lead_seen(&s, "sleep-e"), disp_seen(&s, "w8-sleep")));
    fx.kill(pe);
    fx.kill(p8);
    let s = e.state(ts + 2 * 3_600_000);
    fx.check("8 절전 복귀 첫 회차: 죽은 세션은 일하는 중 아님", not_working(&s, "sleep-e"), lead_seen(&s, "sleep-e"));
    fx.check("8 절전 복귀 첫 회차: 죽은 워커는 도는 중 아님", not_running(&s, "w8-sleep"), disp_seen(&s, "w8-sleep"));

    let fails = fx.fails;
    drop(fx);
    println!("{fails} 실패");
    std::process::exit(if fails == 0 { 0 } else { 1 });
}
