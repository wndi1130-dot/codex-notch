# 스모크 시험

[README](../README.md)에서 옮겨 온 개발용 안내임. 내용은 그대로 두고 말투만 다듬었음.

## 스모크 돌리는 법

`scripts/smoke-*.mjs`와 `scripts/measure-idle.mjs`는 전부 CDP로 **이미 떠 있는** 노치에 붙음. 스크립트가 앱을 띄워 주지는 않아서, 먼저 디버그 포트를 열어 둔 채로 노치를 켜야 함.

### 1. 디버그 포트를 열고 켜기

```powershell
npm run start:debug                          # 9223 포트, Codex는 같이 띄우지 않음
npm run start:debug -- -Port 9333 -WithCodex # 포트 변경 + Codex 동반 실행
```

윈도우에서는 GUI 프로세스를 터미널의 자식으로 띄우면 명령이 끝나는 순간 같이 꺼짐. 그래서 `scripts/start-debug.ps1`은 `scripts/start-detached.ps1`처럼 프로세스 만들기를 Explorer(ShellExecute)에 맡기고, 거기에 `--remote-debugging-port`만 하나 더 얹음.

노치는 두 개가 동시에 뜨지 않음. 이미 떠 있는 노치가 있으면 새로 켠 쪽이 말없이 꺼지니까, 포트를 바꾸려면 먼저 떠 있는 노치부터 꺼야 함.

붙을 준비가 됐는지는 아래 명령으로 확인함.

```powershell
curl.exe -s http://127.0.0.1:9223/json/list
```

`"title": "Codex Notch"`가 보이면 준비된 것임.

### 2. 스모크 돌리기

첫 번째 인자는 늘 포트이고, 안 주면 9223을 씀. 스크립트마다 `{ "passed": ... }` JSON을 stdout에 찍고, 실패하면 종료 코드 1로 끝남.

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

스크린샷을 남기는 스모크(`smoke-artifacts`, `smoke-subtask-hierarchy`)는 두 번째 인자로 저장 경로를 받고, `--no-capture`를 주면 찍지 않음. `smoke-fold.mjs`는 두 번째 인자가 접힌 채로 둘 시간(ms)이고 세 번째가 스크린샷 경로임. 펼친 화면을 찍을 때는 `scripts/capture-expanded.mjs`를 쓰는데, `--assert-active-layout`을 주면 레이아웃 검사가 틀렸을 때 실패로 끝남. 창이 겹치는지는 PowerShell 스크립트 `scripts/smoke-window-guard.ps1`이 따로 봄.

가짜 스냅샷을 넣는 스모크는 도는 동안 렌더러 상태를 잠깐 묶어 뒀다가 끝나면 실제 상태로 돌려놓음. 스크립트가 중간에 죽어도 감시 타이머가 있어서 돌아오긴 하는데, 화면이 이상해 보이면 노치를 접었다 펴거나 다시 켜면 됨.

### 3. 유휴 비용 재기

```powershell
npm run measure:idle                  # 9223 포트에서 60초
node scripts/measure-idle.mjs 9223 120
```

재는 동안 `notch:state`를 몇 번 받았는지, `render()`를 몇 번 불렀는지, 애니메이션 프레임 콜백이 몇 번 돌았는지, 힙이 얼마나 늘었는지, 메인 스레드 태스크에 시간을 얼마나 썼는지를 JSON으로 찍음. 맨 끝에는 사람이 읽을 요약 한 줄이 붙음. 재는 동안 돌던 세션이 있었으면 `idleWindow: false`가 찍히고 요약에도 경고가 붙음. 그래서 유휴 비용은 세션이 다 끝난 뒤에 재야 맞게 나옴.

### 4. 끄기

노치를 펼쳐서 오른쪽 아래 **종료** 버튼을 누르거나, 트레이 아이콘 메뉴에서 **종료**를 고르면 됨. 어느 쪽이든 앱이 알아서 정리하고 꺼지니까 프로세스를 강제로 죽일 필요는 없음.
