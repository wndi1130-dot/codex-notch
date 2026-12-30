<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/brand/hero-dark.svg">
  <img src=".github/brand/hero-light.svg" alt="Codex Notch. Codex and Claude status in one notch at the top of the screen. A black notch sits at the top center of a Windows screen with one status line per AI session. Only the line waiting for my reply has its amber dot lit." width="100%">
</picture>

# Codex Notch

When I have several Codex and Claude sessions running, it's easy to miss the one that has stopped to ask a question or wait for an approval. So I made a small black notch that sits at the top center of the Windows screen and gives each session one line with its progress and remaining usage. Sessions that need your answer get their own marker, so you spot them right away.

[한국어](README.md) · [Download](https://github.com/wndi1130-dot/codex-notch/releases/latest) · [Install and updates (Korean)](docs/install-and-update.md) · [Smoke tests (Korean)](docs/smoke-tests.md) · [Relay, the follow-up app](relay/README.md)

## What it shows

- Whether each live Codex or Claude session is thinking, working, waiting, done, or hit an error.
- What kind of reply a session is waiting for: a question, a choice, a command approval, a file-change approval, a permission approval, an app connection check, or a plain confirmation.
- Usage limits, progress through the plan steps, subtasks, and how many files changed.
- You can open a Codex task straight from the notch or a notification. It uses the official `codex://threads/<thread-id>` link.
- You can send the next instruction from the notch too. Codex gets it through `codex app-server`. For Claude, the instruction goes into a queue file and a `Stop` hook hands it over on the next turn.

The notch re-reads Claude transcripts every 2 seconds while it's open and every 5 seconds while it's folded (`src/main/claude/claude-service.ts`).

## Getting started

There's a Windows x64 installer on the [latest release](https://github.com/wndi1130-dot/codex-notch/releases/latest). Run `Codex-Notch-<version>-x64.exe` and it installs for your account only, into `%LOCALAPPDATA%\Programs\CodexNotch`, without admin rights. Add `/S` for a silent install.

To build it from source you need Node.js and npm.

```powershell
npm install
npm run dist:win     # builds release\Codex-Notch-<version>-x64.exe
```

During development, start it with `npm run dev` and run the tests with `npm test`. A copy started from a checkout leaves shortcuts alone. Only the installed app creates the Start menu, desktop, and Startup shortcuts.

Auto-updates and uninstalling are covered in [docs/install-and-update.md](docs/install-and-update.md) (Korean). The same page explains the hook that starts the notch again if it isn't running when a Claude or Codex session starts.

## What it reads

The notch only reads files on this PC. It doesn't send prompts or session content anywhere.

| Source | Used for |
|---|---|
| `~/.codex/sessions/**/*.jsonl` | Codex session state |
| `~/.claude/sessions/<pid>.json` | Which Claude sessions are alive |
| `~/.claude/projects/**/*.jsonl` | Claude session state, subagents, tokens |
| `~/.claude/tasks/<sid>/*.json` | Progress |

To control Codex (list models, send instructions), the notch starts `codex app-server` as a child process and talks to it over stdio. Claude's remaining usage isn't stored anywhere on disk, so the notch reads what the Claude CLI prints. It never opens your credentials itself.

## Limits

- Windows only. The one installer it builds is x64 NSIS (`electron-builder.yml`).
- It builds its picture from the local files Codex and Claude write. If they change that format, states can come out wrong or blank.
- Checking Claude usage means starting a CLI process that takes 30 seconds to 2 minutes to finish. That's why the notch only checks every 20 minutes while it's open and every 60 minutes while it's folded.
- The installed app connects to GitHub to look for new releases, once 30 seconds after launch and then every 6 hours.
- It's still an MVP. The latest release is v0.2.2, so anything merged into `main` after that may not be in the installer yet.

## More

- [Install, autostart, and updates](docs/install-and-update.md) (Korean)
- [Smoke tests and idle-cost measurements](docs/smoke-tests.md) (Korean)
- [Product contract](docs/product-contract.md)
- [Notes on the usage display fix, 2026-09-17](docs/usage-fix-20260917/05_results.md) (Korean)
- [Design concept board](docs/디자인컨셉_2026-08-01.html) (Korean)
- [Relay](relay/README.md) is a follow-up app in Rust and Tauri that lives in this repo. It also shows which worker a session handed each job to.

## Trademarks and affiliation

This is an English rendering of the notice in [README.md](README.md). The Korean text there is the original.

This project is **not affiliated** with OpenAI or Anthropic. Neither company made, endorsed, or sponsored it.

`OpenAI`, `Codex`, `Anthropic`, and `Claude` are trademarks of their respective owners. This repository includes and draws each company's mark for one reason only, to **identify which agent** a status on screen belongs to. The marks are not used for anything else, and no trademark rights are claimed.

All rights in each mark belong to its owner. The MIT license of this repository applies to the code in it, not to the trademarks.

## License

MIT. See [LICENSE](LICENSE). It doesn't cover the trademarks above.

<sub>Made by [Gwijebi](https://wndi1130-dot.github.io/).</sub>
