//! The state the core emits and the window draws. Times are epoch milliseconds.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Vendor {
    Claude,
    Openai,
    Google,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Ok,
    Warn,
    Bad,
}

impl Level {
    /// Same bands as the mockup: 70% warns, 85% is critical.
    pub fn from_used_percent(used: f32) -> Self {
        if used >= 85.0 {
            Level::Bad
        } else if used >= 70.0 {
            Level::Warn
        } else {
            Level::Ok
        }
    }
}

/// Where a usage number came from. "Not known yet" and "cannot be known" must not look alike.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageSource {
    Live,
    Cached,
    Checking,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UsageWindow {
    pub label: String,
    pub used_percent: f32,
    pub resets_at: Option<i64>,
    /// Reset as the vendor printed it, when it could not be turned into a time.
    pub reset_text: Option<String>,
    /// The vendor says this window is used up, whatever the percentage says.
    pub reached: bool,
    /// Set when this window was read at another time than the rest of its account: web Gemini is
    /// read only when the lane has just used it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at: Option<i64>,
}

/// Usage belongs to an account, never to a vendor alone: a switch must drop the old numbers.
#[derive(Debug, Clone, Serialize)]
pub struct AccountUsage {
    pub vendor: Vendor,
    /// Short hash of the provider's account id. The raw id never leaves the core.
    pub account_key: String,
    pub account_label: String,
    pub windows: Vec<UsageWindow>,
    pub source: UsageSource,
    /// When the numbers were read. 0 when there are none.
    pub observed_at: i64,
    /// Set when the account key changed; the window flashes "계정 바뀜".
    pub switched_at: Option<i64>,
    /// One plain line when the numbers need explaining ("확인 중", "한도 출처 없음 · 오늘 토큰 1.2M").
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityKind {
    Read,
    Edit,
    Test,
    Think,
    Search,
    Wait,
    Delegate,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Activity {
    pub kind: ActivityKind,
    pub label: String,
    pub started_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Step {
    pub kind: ActivityKind,
    pub label: String,
    pub at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LeadState {
    Working,
    NeedsInput,
    Idle,
    Stopped,
}

/// Why something stopped before it finished. The window words each one differently.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StopReason {
    /// A 5-hour or weekly limit, or a provider balance, ran out.
    Quota { resets_at: Option<i64>, detail: Option<String> },
    /// The process disappeared without writing an end record (crash, force kill, reboot).
    Vanished,
    /// No record for a long time while the session claimed to be busy.
    Silent { since: i64 },
    /// The agent wrote an error or abort record.
    Error { detail: Option<String> },
}

/// One top-level agent session (a pill in view A, a left node in view B).
#[derive(Debug, Clone, Serialize)]
pub struct Lead {
    pub id: String,
    pub vendor: Vendor,
    pub title: String,
    pub model: Option<String>,
    pub cwd: Option<String>,
    pub started_at: i64,
    pub updated_at: i64,
    pub state: LeadState,
    pub stop: Option<StopReason>,
    pub activity: Option<Activity>,
    pub steps: Vec<Step>,
    /// Set for a claude-worker session: the worker account it runs on ("worker2"). The main
    /// account's sessions leave it out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    /// While working: when this stretch of work began (the prompt or task that started it). The
    /// screen's clock counts from here, so it never counts from an earlier turn's last tool call.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub busy_since: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Lane {
    Subagent,
    /// claude-worker: a Claude Code session on a second account, supervised from
    /// `~/.ai-harness/state/claude-worker`.
    ClaudeWorker,
    CodexWorker,
    DeepseekWorker,
    /// OpenAI API calls made with `oai-sol`, paid from API credit, not from the Codex plan.
    OpenaiApi,
    /// Personal Dot (`dot-worker`).
    DotWorker,
    /// Vertex work, as the shared spending ledger records it.
    Vertex,
    CosWebGpt,
    Antigravity,
    WebGemini,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchState {
    Running,
    /// Handed off and waiting its turn (a worker queue holds it until memory frees up). Not
    /// running, not finished: never counted as work in progress.
    Queued,
    Done,
    Failed,
    /// Stopped because a limit or a balance ran out.
    QuotaStopped,
    /// A start record with no end record whose process is gone.
    Lost,
}

impl DispatchState {
    pub fn is_terminal(self) -> bool {
        !matches!(self, DispatchState::Running | DispatchState::Queued)
    }
}

/// Where the work went: the right-hand node in view B.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Destination {
    pub key: String,
    pub label: String,
    pub lane: Lane,
    pub vendor: Option<Vendor>,
    /// Provider account behind a worker lane, e.g. "Coral 1" or "River 2".
    pub provider: Option<String>,
}

/// One piece of delegated work, from a lead to a destination.
#[derive(Debug, Clone, Serialize)]
pub struct Dispatch {
    /// operation_id when the harness wrote one, else "<lane>/<run folder>".
    pub id: String,
    pub from_lead: Option<String>,
    /// Working folder of the run, used to find the lead when no session id was recorded.
    pub origin_cwd: Option<String>,
    pub lane: Lane,
    pub dest: Destination,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub task: Option<String>,
    pub state: DispatchState,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub reason: Option<String>,
    /// Destination key this run fell over from (balance ran out, next account took it).
    pub rerouted_from: Option<String>,
    pub tokens: Option<u64>,
    /// When no visible lead could be named: who sent it as far as the record tells — the recorded
    /// session's title when that session is closed now, or the folder its several sessions share.
    pub from_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DestMeter {
    pub dest_key: String,
    /// None when no number exists for this destination; the ring is drawn empty, not zero.
    pub fraction: Option<f32>,
    pub label: String,
    pub level: Level,
}

/// Web GPT-6 Pro chats sent since the weekly cap last reset. ChatGPT shows neither the cap nor
/// the reset anywhere Relay can read, so both come from the user (see `pro.rs`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProCount {
    pub used: u32,
    /// The weekly cap of the Codex account's plan. None when that plan has GPT-6 Pro but no
    /// known number (Pro 500): the count is shown alone.
    pub cap: Option<u32>,
    /// That plan, as a label ("Pro 500"). None until the Codex plan has been read.
    pub plan: Option<String>,
    /// Start of the current weekly window.
    pub since: i64,
    pub resets_at: i64,
}

/// Which Google accounts the Gemini numbers belong to. Antigravity and the lane's Chrome (web Gemini
/// and AI Studio) can be signed in to different accounts, and each can change on its own.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct GeminiAccounts {
    /// Masked address the Antigravity CLI last ran as; None while no run log has said.
    pub agy: Option<String>,
    /// The CLI's last run was not signed in.
    pub agy_signed_out: bool,
    /// When Relay saw the Antigravity account change (or sign out); numbers older than that are gone.
    pub agy_switched_at: Option<i64>,
    /// Masked address of the lane Chrome's Google account.
    pub web: Option<String>,
    /// The lane Chrome explicitly has no signed-in Google account.
    pub web_signed_out: bool,
    /// When that account changed; web numbers read before then are gone until the next web use.
    pub web_switched_at: Option<i64>,
}

/// Window-only activity. Never forward request text, responses, account data or local paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChannelEvent {
    pub channel: &'static str,
    pub source_id: Option<String>,
    pub source_title: Option<String>,
    #[serde(skip)]
    pub match_path: Option<String>,
    #[serde(skip)]
    pub input_path: Option<String>,
    pub id: String,
    pub model: String,
    pub node: Option<String>,
    /// Folder or project the work belongs to; never a prompt or an answer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Why it did not finish, in a few words.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub state: &'static str,
    pub started_at: i64,
    pub ended_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RelayState {
    pub channels: Vec<ChannelEvent>,
    pub origin_sessions: std::collections::BTreeMap<String, String>,
    /// Monotonically increasing sequence per engine emission so late `latest_state` calls never
    /// overwrite a newer pushed state in the window.
    pub seq: u64,
    pub accounts: Vec<AccountUsage>,
    pub gemini: GeminiAccounts,
    /// AI Studio asks in the last 24 hours (it shows no limit number anywhere).
    pub ais: Option<crate::aistudio::AisUsage>,
    /// claude-worker accounts (second Claude logins). Kept apart from `accounts` so the main
    /// Claude account's numbers are never mixed with a worker account's.
    pub worker_accounts: Vec<AccountUsage>,
    /// None while no cap has been set up.
    pub pro: Option<ProCount>,
    pub leads: Vec<Lead>,
    pub dispatches: Vec<Dispatch>,
    pub meters: Vec<DestMeter>,
    /// Parallel worker runs with their tasks, and every lane's last 12 hours.
    pub fleet: crate::fleet::Fleet,
    pub updated_at: i64,
    /// Sources that could not be read this round, in plain words. Empty when all is well.
    pub problems: Vec<String>,
}
