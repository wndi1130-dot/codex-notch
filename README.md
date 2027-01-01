<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/brand/hero-dark.svg">
  <img src=".github/brand/hero-light.svg" alt="Codex Notch. 코덱스·클로드 상태를 화면 위 노치 하나에. 윈도우 화면 위 가운데에 검은 노치가 붙어 있고, 그 안에 AI 세션마다 상태 줄이 하나씩 있음. 내 답을 기다리는 줄에만 호박색 점이 켜져 있음." width="100%">
</picture>

# Codex Notch

코덱스(Codex)와 클로드(Claude) 세션을 여러 개 띄워 두면 어느 쪽이 질문이나 승인을 기다리며 멈춰 있는지 놓치기 쉬움. 그래서 윈도우 화면 위 가운데에 작은 검은 노치를 띄우고, 세션마다 진행 상태와 남은 사용량을 한 줄씩 보이게 만들었음. 내 답이 필요한 세션에는 표시가 따로 붙어서 바로 눈에 들어옴.

[English](README.en.md) · [내려받기](https://github.com/wndi1130-dot/codex-notch/releases/latest) · [설치와 업데이트](docs/install-and-update.md) · [스모크 시험](docs/smoke-tests.md) · [Relay(후속 앱)](relay/README.md)

## 보여 주는 것

- 지금 살아 있는 코덱스·클로드 세션이 생각 중인지, 작업 중인지, 기다리는 중인지, 끝났는지, 오류가 났는지 보여 줌.
- 내 답이 필요할 때는 무슨 요청인지도 나눠 보여 줌. 질문, 선택, 명령 승인, 파일 변경 승인, 권한 승인, 앱 연결 확인, 확인으로 나뉨.
- 사용량 한도, 진행률(계획 단계), 하위 작업, 바뀐 파일 수도 같이 나옴.
- 노치나 알림에서 코덱스 작업을 공식 `codex://threads/<thread-id>` 링크로 바로 열 수 있음.
- 다음 지시도 노치에서 바로 보낼 수 있음. 코덱스에는 `codex app-server`로 보내고, 클로드는 큐 파일에 적어 두면 `Stop` 훅이 다음 턴에 넘겨 줌.

클로드 세션 기록은 노치를 펼쳐 두면 2초마다, 접어 두면 5초마다 다시 읽음(`src/main/claude/claude-service.ts`).

## 시작하기

윈도우 x64용 설치본은 [최신 릴리스](https://github.com/wndi1130-dot/codex-notch/releases/latest)에 있음. `Codex-Notch-<버전>-x64.exe`를 실행하면 관리자 권한 없이 내 계정에만 `%LOCALAPPDATA%\Programs\CodexNotch`로 깔림. 묻지 않고 조용히 깔려면 `/S`를 붙이면 됨.

소스에서 직접 빌드하려면 Node.js와 npm이 있어야 함.

```powershell
npm install
npm run dist:win     # release\Codex-Notch-<version>-x64.exe 생성
```

개발할 때는 `npm run dev`로 띄우고 `npm test`로 시험을 돌림. 체크아웃에서 띄운 앱은 바로가기를 건드리지 않음. 시작메뉴·바탕화면·시작프로그램 바로가기는 설치본만 만듦.

자동 업데이트와 지우는 법은 [docs/install-and-update.md](docs/install-and-update.md)에 적어 뒀음. 클로드나 코덱스 세션이 시작될 때 노치가 꺼져 있으면 다시 띄워 주는 훅 설정도 같은 문서에 있음.

## 읽는 데이터

노치는 이 PC에 있는 파일만 읽음. 프롬프트나 세션 내용은 어디로도 보내지 않음.

| 출처 | 쓰는 곳 |
|---|---|
| `~/.codex/sessions/**/*.jsonl` | 코덱스 세션 상태 |
| `~/.claude/sessions/<pid>.json` | 살아 있는 클로드 세션 |
| `~/.claude/projects/**/*.jsonl` | 클로드 세션 상태·서브에이전트·토큰 |
| `~/.claude/tasks/<sid>/*.json` | 진행률 |

코덱스 쪽 제어(모델 조회, 지시 보내기)는 `codex app-server`를 자식 프로세스로 띄워 stdio로 주고받음. 클로드의 남은 사용량은 디스크 어디에도 없어서 클로드 CLI가 찍어 주는 값을 읽음. 자격 증명 파일은 직접 열지 않음.

## 못 하는 것

- 윈도우에서만 돌아감. 설치본도 x64 NSIS 하나만 만듦(`electron-builder.yml`).
- 코덱스와 클로드가 남기는 로컬 파일을 읽어서 상태를 만드는 방식이라, 그 파일 형식이 바뀌면 상태가 틀리거나 비어 보일 수 있음.
- 클로드 사용량을 확인하려면 CLI 프로세스를 하나 띄워야 하는데, 끝나기까지 30초에서 2분쯤 걸림. 그래서 펼쳐 있을 때는 20분, 접혀 있을 때는 60분에 한 번만 확인함.
- 설치본은 새 릴리스가 나왔는지 보려고 GitHub에 접속함. 켜고 30초 뒤에 한 번 보고, 그 뒤로는 6시간마다 봄.
- 아직 MVP 개발 중임. 최신 릴리스가 v0.2.2라서 그 뒤에 `main`에 들어온 변경은 설치본에 없을 수 있음.

## 더 보기

- [설치·자동 시작·업데이트](docs/install-and-update.md)
- [스모크 시험과 유휴 비용 실측](docs/smoke-tests.md)
- [제품 약속(영문 원문)](docs/product-contract.md)
- [사용량 표시 수정 기록(2026-09-17)](docs/usage-fix-20260917/05_results.md)
- [디자인 컨셉 보드](docs/디자인컨셉_2026-08-01.html)
- [Relay](relay/README.md)는 같은 저장소에 든 Rust·Tauri 후속 앱임. 세션이 어느 일꾼에게 무슨 일을 넘겼는지까지 보여 줌.

## 상표와 소속

이 프로젝트는 OpenAI 및 Anthropic 과 **무관하다**. 두 회사가 만들지도, 보증하지도,
후원하지도 않았다.

`OpenAI`, `Codex`, `Anthropic`, `Claude` 는 각 소유자의 상표다. 이 저장소가 각
회사의 마크를 담고 그리는 이유는 오직 하나 — 화면에 보이는 상태가 **어느 에이전트의
것인지 식별하기 위해서**다. 다른 용도로 쓰지 않으며, 상표권을 주장하지 않는다.

각 마크의 권리는 해당 소유자에게 있다. 이 저장소의 MIT 라이선스는 여기 담긴 코드에
적용되고 상표에는 적용되지 않는다.

## 라이선스

MIT 라이선스임. 자세한 내용은 [LICENSE](LICENSE)에 있고, 위 상표에는 적용되지 않음.

<sub>[귀제비](https://wndi1130-dot.github.io/)가 만들었음</sub>
