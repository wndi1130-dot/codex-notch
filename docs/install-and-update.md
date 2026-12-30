# 설치·자동 시작·업데이트

[README](../README.md)에서 옮겨 온 자세한 안내임. 내용은 그대로 두고 말투만 다듬었음.

## 설치와 실행

기준은 설치본임. 체크아웃에서 직접 띄우는 건 개발용이라 그때는 바로가기를 건드리지 않음. 시작메뉴·바탕화면·시작프로그램 바로가기는 설치된 앱만 만들고 관리함.

```
npm run dist:win
```

돌리면 `release\Codex-Notch-<version>-x64.exe`가 나옴. 실행하면 관리자 권한 없이 내 계정에만 `%LOCALAPPDATA%\Programs\CodexNotch`로 깔림. 묻지 않고 조용히 깔려면 `/S`를 붙이면 됨.

설치본은 처음 뜰 때 바로가기를 세 군데에 만듦.

| 위치 | 용도 |
|---|---|
| 시작메뉴 | 다시 켜기 |
| 바탕화면 | 다시 켜기 |
| 시작프로그램 | 로그인하면 자동으로 켜짐 (트레이에서 끌 수 있음) |

지우려면 설정 → 앱에서 `Codex Notch`를 제거하거나 `%LOCALAPPDATA%\Programs\CodexNotch\Uninstall CodexNotch.exe`를 실행하면 됨.

### 에이전트를 켜면 노치도 같이 켜짐

`scripts/ensure-notch-running.mjs`를 두 에이전트의 `SessionStart` 훅에 걸어 두면, 세션이 시작될 때 노치가 꺼져 있는 경우에만 다시 띄움. 뒤에서 계속 지켜보는 프로세스는 따로 없음.

- 클로드: `~/.claude/settings.json`의 `hooks.SessionStart`
- 코덱스: `~/.codex/hooks.json`의 `hooks.SessionStart`

노치가 살아 있는지는 `%LOCALAPPDATA%\codex-notch\runtime.json`에 적힌 pid로 봄. 프로세스 목록을 뒤지지 않아서 훅에서 몇 밀리초면 끝남.

## 자동 업데이트

설치본은 켜고 30초 뒤에 한 번, 그 뒤로 6시간마다 새 릴리스가 있는지 봄. 내려받기는 뒤에서 조용히 하고, **설치는 사용자가 앱을 끌 때** 함. 노치는 일부러 신경 안 쓰고 두는 창이라 업데이트가 앞으로 튀어나오면 안 되기 때문임.

릴리스는 `npm run dist:win -- --publish always`로 올림. `GH_TOKEN`이 있어야 함.
