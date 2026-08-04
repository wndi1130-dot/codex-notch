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

## 스모크 돌리는 법

`scripts/smoke-*.mjs` 와 `scripts/measure-idle.mjs` 는 전부 CDP로 **이미 떠 있는** 노치에 붙는다. 앱을 띄우는 것은 스크립트의 일이 아니므로, 먼저 디버그 포트를 연 채로 기동해야 한다.

### 1. 디버그 포트로 기동

```powershell
npm run start:debug                          # 9223 포트, Codex는 같이 띄우지 않음
npm run start:debug -- -Port 9333 -WithCodex # 포트 변경 + Codex 동반 실행
```

Windows에서 GUI 프로세스를 터미널의 자식으로 띄우면 명령이 끝나는 순간 같이 죽는다. `scripts/start-debug.ps1` 은 `scripts/start-detached.ps1` 과 같은 방식으로 Explorer(ShellExecute)에 프로세스 생성을 맡겨 이를 피하고, 거기에 `--remote-debugging-port` 만 얹는다.

노치는 중복 인스턴스를 거부한다. 이미 떠 있는 노치가 있으면 새 기동은 조용히 종료되므로, 포트를 바꾸려면 먼저 기존 노치를 끝내야 한다.

붙을 준비가 됐는지는 이렇게 확인한다.

```powershell
curl.exe -s http://127.0.0.1:9223/json/list
```

`"title": "Codex Notch"` 가 보이면 된다.

### 2. 스모크 실행

첫 번째 인자는 언제나 포트이고 기본값은 9223이다. 각 스크립트는 `{ "passed": ... }` JSON을 stdout에 찍고, 실패하면 종료 코드 1로 끝난다.

```powershell
node scripts/smoke-fold.mjs                 # 접기·펼치기 애니메이션과 창 크기
node scripts/smoke-status-ring.mjs          # 액체 게이지(삭제된 링 구현이 남아있지 않은지 포함)
node scripts/smoke-summary.mjs              # 요약 한 줄의 줄바꿈·잘림
node scripts/smoke-session-access.mjs       # 세션 접근 등급과 선택
node scripts/smoke-subtask-hierarchy.mjs    # 본작업/하위 작업 계층
node scripts/smoke-render-performance.mjs   # 같은 데이터 재렌더 비용과 DOM 재사용
node scripts/smoke-instruction-touch.mjs    # 지시 입력의 마우스·터치 동작
node scripts/smoke-artifacts.mjs            # 산출물 카드
node scripts/smoke-controls.mjs 9223 .codex/codex-notch-controls.png
node scripts/smoke-live-telemetry.mjs       # 지금 떠 있는 실제 세션 값 대조
```

스크린샷을 남기는 스모크(`smoke-artifacts`, `smoke-subtask-hierarchy`)는 두 번째 인자로 저장 경로를 받고 `--no-capture` 로 촬영을 끌 수 있다. `smoke-fold.mjs` 는 두 번째 인자가 접힌 상태 유지 시간(ms), 세 번째가 스크린샷 경로다. `scripts/capture-expanded.mjs` 는 펼친 화면 캡처용이고 `--assert-active-layout` 을 주면 레이아웃 검사를 실패로 반영한다. 창 겹침 검사는 PowerShell 쪽 `scripts/smoke-window-guard.ps1` 이 따로 담당한다.

가짜 스냅샷을 주입하는 스모크는 실행하는 동안 렌더러의 상태를 잠시 고정했다가 끝나면 실제 상태로 되돌린다. 도중에 스크립트가 죽어도 되돌아가지만(감시 타이머 포함), 화면이 이상해 보이면 노치를 접었다 펴거나 다시 기동하면 된다.

### 3. 유휴 비용 실측

```powershell
npm run measure:idle                  # 9223 포트에서 60초
node scripts/measure-idle.mjs 9223 120
```

관측 창 동안의 `notch:state` 수신 횟수, `render()` 호출 횟수, 애니메이션 프레임 콜백 수, 힙 증가, 메인 스레드 태스크 시간을 JSON으로 찍고 마지막에 사람이 읽을 요약 한 줄을 덧붙인다. 관측 중 활성 세션이 있었으면 `idleWindow: false` 와 함께 요약에 경고가 붙는다. 유휴 비용을 보려면 세션이 모두 끝난 뒤에 재야 한다.

### 4. 종료

노치를 펼친 뒤 오른쪽 아래 **종료** 버튼을 누르거나, 트레이 아이콘 메뉴의 **종료** 를 쓴다. 둘 다 앱이 스스로 정리하고 내려가므로 프로세스를 강제로 죽일 필요는 없다.

## Development status

The repository is in active MVP development. Release publication and X promotion are intentionally gated until the packaged app and rendered UI have passed local verification.

## 설치와 실행

설치본이 정본이다. 체크아웃에서 직접 띄우는 것은 개발용이고, 그때는 바로가기를
건드리지 않는다 — 설치된 앱만 시작메뉴·바탕화면·시작프로그램 바로가기를 소유한다.

```
npm run dist:win
```

`release\Codex-Notch-<version>-x64.exe` 가 나온다. 실행하면 사용자 단위로
`%LOCALAPPDATA%\Programs\CodexNotch` 에 설치된다(관리자 권한 불필요).
무인 설치는 `/S`.

설치본은 처음 뜰 때 세 곳에 바로가기를 만든다.

| 위치 | 용도 |
|---|---|
| 시작메뉴 | 다시 켜기 |
| 바탕화면 | 다시 켜기 |
| 시작프로그램 | 로그인 시 자동 시작 (트레이에서 끌 수 있다) |

제거는 설정 → 앱에서 `Codex Notch` 를 제거하거나
`%LOCALAPPDATA%\Programs\CodexNotch\Uninstall CodexNotch.exe` 를 실행한다.

### 에이전트를 켜면 노치가 살아난다

`scripts/ensure-notch-running.mjs` 를 양쪽 에이전트의 `SessionStart` 훅에 걸어두면
세션이 시작될 때 노치가 꺼져 있는 경우에만 다시 띄운다. 감시 프로세스는 없다.

- 클로드: `~/.claude/settings.json` 의 `hooks.SessionStart`
- 코덱스: `~/.codex/hooks.json` 의 `hooks.SessionStart`

노치 생존 여부는 `%LOCALAPPDATA%\codex-notch\runtime.json` 의 pid 로 판정한다.
프로세스를 열거하지 않으므로 훅 경로에서 수 밀리초면 끝난다.

## 자동 업데이트

설치본은 시작 30초 뒤와 이후 6시간마다 새 릴리스를 확인한다. 받는 것은 조용히
background 에서 하고, **설치는 사용자가 종료할 때** 이뤄진다 — 노치는 일부러 안 보는
창이라 업데이트가 앞으로 나서면 안 된다.

릴리스는 `npm run dist:win -- --publish always` 로 올린다. `GH_TOKEN` 이 필요하다.

## 상표와 소속

이 프로젝트는 OpenAI 및 Anthropic 과 **무관하다**. 두 회사가 만들지도, 보증하지도,
후원하지도 않았다.

`OpenAI`, `Codex`, `Anthropic`, `Claude` 는 각 소유자의 상표다. 이 저장소가 각
회사의 마크를 담고 그리는 이유는 오직 하나 — 화면에 보이는 상태가 **어느 에이전트의
것인지 식별하기 위해서**다. 다른 용도로 쓰지 않으며, 상표권을 주장하지 않는다.

각 마크의 권리는 해당 소유자에게 있다. 이 저장소의 MIT 라이선스는 여기 담긴 코드에
적용되고 상표에는 적용되지 않는다.

## 읽는 데이터

노치는 이 기기의 로컬 파일만 읽는다. 어디로도 보내지 않는다.

| 출처 | 쓰는 곳 |
|---|---|
| `~/.codex/sessions/**/*.jsonl` | 코덱스 세션 상태 |
| `~/.claude/sessions/<pid>.json` | 살아있는 클로드 세션 |
| `~/.claude/projects/**/*.jsonl` | 클로드 세션 상태·서브에이전트·토큰 |
| `~/.claude/tasks/<sid>/*.json` | 진행률 |

코덱스 제어(모델 조회·지시 전송)는 `codex app-server` 자식 프로세스를 stdio 로 띄워
쓴다. 클로드 지시는 큐 파일을 남기고 `Stop` 훅이 다음 턴에 전달한다.
