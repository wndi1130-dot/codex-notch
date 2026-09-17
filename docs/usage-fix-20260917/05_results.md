# 구현·시험 결과 (2026-09-17)

## 바뀐 파일 (이번 작업)
- `src/main/codex/app-server-client.ts`
  - `parseAppServerRateLimitRead` 추가: accountId를 sha256 해시로 보관하고, `rateLimitReachedType`은 `reached`로 보존.
  - 부분 알림과 `account/updated`는 값으로 쓰지 않고 읽기 신호로만 씀.
  - `requestUsageRefresh`: 한 번에 하나만 읽고, 밀린 요청은 1회로 합침. 신호로 인한 읽기는 10초 간격.
  - `recycle()`: 노치가 보낸 턴이 돌고 있으면 끝난 뒤 실행.
  - 응답이 없을 때(시간 초과)만 자식을 1회 교체.
  - 시작 백오프를 5/15/30/60/120초로 줄임.
  - 가짜 자식 프로세스를 주입할 수 있게 함.
- `src/main/codex/codex-service.ts`
  - 롤아웃 사용량 합성(`latestRateLimits`, `resolveStableRateLimits`)을 삭제하고 `activeRateLimits`로 교체.
  - 계정 키가 바뀌면 이력·캐시를 폐기.
  - `usageStatus` 추가.
  - 롤아웃 기록 시각이 새로 생기면 `usage-hint`를 냄.
  - `auth.json`은 stat만 함. 기존 1초 틱 5회에 1회 확인하고, 두 번 같게 보이면 `auth-changed`.
- `src/main/codex/rate-limit-cache.ts`: 캐시 v2(`accountKey` 필수). v1은 무시.
- `src/main/codex/jsonl-session-store.ts`: 레코드마다 `rateLimitsAt`(실제 기록 시각)를 보관.
- `src/main/codex/instruction-controller.ts`
  - 읽기 결과와 오류를 서비스로 전달. 사용량 오류는 더 이상 지시 상태에 섞지 않음.
  - `auth-changed` → recycle, `usage-hint` → 읽기.
- `src/shared/contracts.ts`: `RateLimitView.reached`와 `UsageStatus` 추가.
- `src/main/notifier.ts`: 알림은 일반 버킷만 보냄. 모델 전용 버킷은 알리지 않음.
- `src/renderer/app.ts`, `src/renderer/styles.css`
  - 표시 중인 세션의 모델로 버킷을 고름.
  - `…`(확인 중)·`—`(사용 불가)·흐림(마지막 확인값)·한도 도달(critical)을 구분해 표시.
- 시험
  - `tests/app-server-rate-limits.test.ts`, `tests/rate-limit-cache.test.ts`, `tests/instruction-control.test.ts` 수정.
  - `tests/usage-refresh.test.ts` 신규.
  - `tests/control-surface.test.ts`는 08-17 미커밋 변경과 섞임(이번 변경은 정규식 1줄).
- 08-17 미커밋 변경(손대지 않음): `scripts/ensure-notch-running.mjs`, `src/main/claude/claude-usage.ts`, `src/main/main.ts`, `src/main/runtime-marker.ts`, `tests/claude-usage.test.ts`, `tests/runtime-marker.test.ts`, `tests/control-surface.test.ts`(대부분).

## 시험
- `npm test`: 수정 전 110개 통과 → 수정 후 124개 통과, 실패 0.
- 신규 엣지 시험(스텁 App Server·가짜 스토어):
  - 부분 알림이 버킷을 지우지 않음.
  - 100건 폭주를 읽기 2회로 합침.
  - 서버가 오류로 답하면 재시작하지 않음.
  - recycle 1회 = 자식 교체 1회 + 읽기 1회, 연결 끊김 보고 없음.
  - 읽는 중 recycle해도 간격 대기 없이 새 자식을 읽음.
  - 실행 중 턴이 있으면 recycle을 미룸.
  - 시작 실패 시 5초 백오프, recycle이 백오프를 해제.
  - 첫 읽기 전 캐시 숨김.
  - A→B 전환 시 폐기, 오류 때 같은 계정 값은 흐리게 유지.
  - 로그인 변경 뒤 로그아웃이면 옛 계정 값 대신 `unavailable`.
  - accountId가 없으면 캐시에 쓰지 않음.
  - 롤아웃 기록은 기준선 이후 새 것만 신호로 씀.
  - auth 스탬프는 두 번 연속 확인해야 1회 보고.

## 실측 (수정본 디버그 실행)
- 기동 직후 게이지: `live`, 일반 주간 2% 남음, critical 색 구간. 버킷 3개 보존(Codex 주간, Spark 5시간·주간). 캐시 파일은 v2, 계정 키 64자.
- App Server 자식 1개. 노치 종료 뒤 0개.
- `codex exec -m gpt-5.6-luna` 1턴(02:08:08~02:08:32 UTC):
  - 02:08:25.577 롤아웃 rate_limits 기록
  - 02:08:25.956 `usage-hint`(0.4초 뒤)
  - 02:08:32.473 전체 읽기 완료(기록 뒤 6.9초. 직전 5분 주기 읽기가 02:08:22에 있어 10초 간격만큼 대기)
  - 3-0 전제 확인: 다른 App Server의 턴은 노치 자식에 알림이 오지 않고, 롤아웃 신호로만 잡힘(`usage-hint` 뒤에 읽기).

## 효율 (60초 유휴, `measure:idle`)
| | 옛 설치본(08-17) | 수정본 |
|---|---|---|
| notch:state | 85 | 89 |
| render | 25 | 29 |
| 메인스레드 태스크 | 374.7ms | 387.3ms (+3.4%) |
| Electron 메인 CPU | 5.81초 | 4.16초 |
| 핸들 | 1068→1064 | 934→934 |
| App Server 자식 | 1 | 1 |

- 상시 `setInterval`은 `src/main/codex`에서 HEAD와 같은 2개(5분 주기 읽기, 1초 틱). 새 루프는 없음.
- 측정 시점이 달라 다른 세션 활동량이 조금 다르다. 옛 설치본은 기동 40초 뒤에 측정했다.

## 미룬 것
- 클로드 사용량 실행 파일 버전 문자열 정렬(A1)·조회 비용(A2): `claude-usage.ts`가 08-17 미커밋 파일이라 보류.
- 런타임 마커 미기록: 별건.
- v2 캐시는 기록만 하고, 이번 설계에서는 표시에 쓰지 않는다(첫 읽기 전 숨김 결정). 읽기 실패 때만 같은 계정 값을 흐리게 보여준다.

## 웹 SOL 코드 검토 반영 (07_web_code_review.md, Sol·매우 높음·COS)
- 고침 1 · `app-server-client.ts`: 턴 실행 중 로그인이 바뀌면 재시작 대기 중에도 옛 자식에게 읽기가 나가 옛 계정 값이 다시 보일 수 있었다.
  - 대기 중에는 읽지 않는다.
  - 로그인 변경 전에 시작한 읽기 결과는 버린다(`#generation`).
- 고침 2 · `instruction-controller.ts`: 유휴 중 App Server가 끊겨도 게이지가 `live`로 남았다. 이제 마지막 확인값(흐림)으로 내린다.
- 고침 3 · `app.ts`: 읽기는 성공했는데 표시 모델에 맞는 주간 한도가 없으면 계속 `…`로 보였다. 이제 `—`과 "이 세션 모델에 맞는 주간 한도 없음"으로 표시한다.
- 문서만 수정: 버킷 선택의 "같은 기본 모델 전용" 단계는 기존 규칙이라 유지하고, 04_judgment.md에 기록했다.
- 보류: 알림의 사라진 버킷 상태 정리(검토자도 추측으로 표시함).
- 시험:
  - 새 시험 2개: 턴 대기 중 옛 자식 읽기 차단, 로그인 변경 전 읽기 폐기.
  - 기존 시험 보강 2개: 유휴 끊김 → 사용량 오류, JSONL 기록 시각 → `rateLimitsAt`.
  - `npm test`: 124 → 126개 통과, 실패 0.
- 재빌드·재설치(11:23 빌드), 설치본에 반영된 것을 확인했다.

## 사용자 확인
- 2026-09-17: 실제 계정을 바꾸자 사용 한도 표시도 바뀌는 것을 사용자가 확인했다.

## 후속 (사용자 "추천대로" 지시, 09-17)
- 커밋 3개로 나눔: 08-17 런타임 마커·창 가드 → 사용량 수정 → Claude 빌드 선택.
- 런타임 마커: 해결됨. 11:23 설치본에서 `runtime.json` 박동을 확인했다(pid 32824, 시작 뒤 300초에 heartbeat 갱신).
- A1: `resolveClaudeCommand`가 버전을 숫자로 비교하도록 고침. 시험 1개 추가, `npm test` 127개 통과.
- A2: `/usage` 조회는 네이티브 2.1.219에서 9.6초, npm 2.1.231에서 8.5초 걸린다. CPU는 0.1~0.25초라 대부분 대기 시간이므로 5분 간격은 그대로 둔다.
- 남은 것: 알림에서 사라진 버킷 키 정리(검토자 추측, 보류).
