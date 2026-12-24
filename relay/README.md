# Relay

Relay is a small always-on-top Windows panel that shows what your AI sessions are doing right now: which session handed which job to which worker, how each job is going, and how much of every plan is left. It is the Rust and Tauri successor of Codex Notch in this repository.

Relay reads records that are already on the machine and has no network code of its own. For the usage numbers it asks the vendors' own command-line tools every 5 to 20 minutes. It shows recorded states only: a job without a record of its end is shown as lost, never as still running. The settings page can also add, order and remove Claude worker accounts.

## What it reads

| Lane | Record |
|---|---|
| Claude, Codex, Antigravity sessions | their own local session files |
| Claude and Codex workers, web Gemini, COS, AI Studio | the job folders of the local harness |
| DeepSeek, swarms and single runs | `~/.claude/ds-worker/receipts` and `locks` |
| OpenAI API, Dot, Vertex | the ledgers under `~/.ai-harness/state` |

## Run it

You need Rust and, for the GNU toolchain, WinLibs (`scripts/cargo.sh` finds it).

```bash
cd relay
bash scripts/cargo.sh build -p relay --release   # with the MSVC toolchain, plain cargo works too
cargo test --workspace
```

Open `ui/index.html` in a browser to see the screen with example data.

## Screen tests

Both tests need [Playwright](https://playwright.dev) and a Chromium build.

```bash
NODE_PATH=<folder with playwright> RELAY_CHROMIUM=<browser> node scripts/deck-test.cjs
NODE_PATH=<folder with playwright> RELAY_CHROMIUM=<browser> node scripts/window-test.cjs
```

- `deck-test.cjs` checks the numbers on screen, and that a press swaps the picture and nothing else: the window keeps its size, the bar stands still and nothing fades out first.
- `window-test.cjs` checks folding, unfolding, late or missing states and reduced motion.

## Rules for motion

The window is drawn without the GPU, so every repaint costs CPU time.

1. Endless animations are stepped by one clock in `ui/comets.js`. It reads all of them first and then sets all of them.
2. Transitions use `opacity` and `transform` only.
3. The bar at the top never moves, and the open window never shrinks.

## License

MIT, see [LICENSE](../LICENSE).
