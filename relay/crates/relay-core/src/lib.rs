//! Relay core: reads local agent records and builds the state the window draws.
//! No network, no credentials: every source is a file another tool already wrote, plus the
//! vendors' own CLIs asked for usage the same way the user would.

pub mod aistudio;
pub mod alert;
pub mod antigravity;
pub mod claude;
pub mod claude_note;
pub mod claude_worker;
pub mod codex;
pub mod engine;
pub mod files;
pub mod fleet;
pub mod gemini;
pub mod harness;
pub mod pro;
pub mod probe;
pub mod probes;
pub mod state;
pub mod text;
pub mod time;
pub mod usage;
pub mod worker_admin;
