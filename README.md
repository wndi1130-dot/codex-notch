# Codex Notch

A privacy-first Windows notch for live Codex status, active sessions, rate limits, progress, and requests that need user attention.

## Product contract

- Reads Codex state locally; no prompt, reasoning, or session content is uploaded.
- Opens a task with the official `codex://threads/<thread-id>` deep link.
- Uses distinct visual signals for questions, command approvals, file approvals, permission requests, connector prompts, and confirmations.
- Installs per user and runs as the current user (`asInvoker`), so normal launch and updates do not require UAC.
- Keeps one self-healing notch window pinned above ordinary Windows apps, including Codex.
- Registers Codex Notch as a per-user Windows login item. Login startup keeps the notch ready without forcing Codex to open.
- A direct Codex Notch launch starts or activates Codex as its paired companion; duplicate notch instances are rejected.

## Development status

The repository is in active MVP development. Release publication and X promotion are intentionally gated until the packaged app and rendered UI have passed local verification.
