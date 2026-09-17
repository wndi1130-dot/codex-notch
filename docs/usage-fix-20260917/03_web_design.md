1. 원인 R1~R5 검토 및 추가 원인
R1. 부분 알림이 실시간 값을 통째로 덮는다 — 동의, 다만 해결책은 “병합”보다 “전체 재조회” 권고

코드상 명확하다. account/rateLimits/updated가 오면 parseAppServerRateLimits(message.params) 결과를 그대로 emit하고(app-server-client.ts:387-391), CodexService.setLiveRateLimits()가 기존 배열을 통째로 교체한다(codex-service.ts:357-360). 재현처럼 codex와 codex_bengalfox 두 버킷이 있는 계정에서는 sparse 알림 하나가 다른 버킷을 지울 수 있다.

다만 C1의 Map<limitId,...> 병합보다 sparse 알림 자체를 값으로 쓰지 말고 account/rateLimits/read 재조회의 invalidation 신호로만 쓰는 편이 단순하고 안전하다. 스키마 자체가 “merge or refetch”를 허용하고, 재조회하면 동시에 전체 버킷과 accountId까지 얻는다.

R2. 계정 전환을 모른다 — 동의

현재 rate read는 accountId를 버린다. parseAppServerRateLimits() 반환형이 RateLimitView[]뿐이다(app-server-client.ts:177-187). account/updated, account/read 처리도 없다. 캐시는 v1 {observedAt, rateLimits}뿐이다(rate-limit-cache.ts:12-22, 61-70).

또 “자식 재시작”을 구현하려면 주의할 점이 있다. 현재 public 종료 API인 dispose()는 #disposed=true로 영구 종료한다(app-server-client.ts:299-304). 따라서 계정 전환용으로는 별도 restart/recycle 경로가 필요하다.

R3. 롤아웃 값에 지금 시각을 찍는다 — 강하게 동의

더 심각하다. latestRateLimits()가 반환하는 값에는 rate-limit 레코드 시각 자체가 없다. JSONL 파서는 실제 timestamp를 이미 계산하지만(jsonl-session-store.ts:474), token_count에서 state.rateLimits = parsed만 남긴다(539-541). ParsedSession도 rateLimits만 있고 관측시각이 없다(37-40).

그 뒤 codex-service.ts:460-470에서 매 1초 rebuild마다 같은 과거 롤아웃 값에 **새로운 now**를 부여한다. 따라서 단순 stale 표시뿐 아니라 캐시와 소진 예측 history까지 계속 오염시킨다.

R4. 실패가 안 보이고 복구가 느리다 — 부분 동의

1→2→4→8→15분 startup backoff는 확인된다(app-server-client.ts:189-195,306-323). 5분 rate poll도 맞다(245-265).

다만 “텔레메트리가 모델 요청에 묶여 있으므로 시작 자체가 늦다”는 원인 강도는 낮춰야 한다. 실제 renderer는 시작 시 즉시 refreshModels()를 호출한다(app.ts:1993), models()가 #ensureTelemetry()를 부른다(instruction-controller.ts:82-91). 정상 렌더러 기동에서는 결국 바로 시작된다. 구조적으로 분리할 가치는 있지만 현재 먹통의 주원인이라고 보기는 어렵다.

오류 표시 문제는 맞다. rate read 실패가 마지막 thread가 있으면 그 thread 오류로 귀속되고(instruction-controller.ts:172-190), 게이지 자체에는 live/cache/unavailable 상태가 없다.

R5. 부수 — 부분 동의

런타임 마커는 이번 사용량 수정과 분리하는 것이 맞다.

반면 rateLimitReachedType은 단순 표시 누락보다 한 단계 앞의 문제다. app-server 파서가 버킷의 primary/secondary만 읽고 rateLimitReachedType, planType을 버린다(app-server-client.ts:167-174). JSONL 파서도 동일하다(jsonl-session-store.ts:355-362). 따라서 C5에서 이를 사용하려면 먼저 파싱/계약을 확장해야 한다.

추가 원인 R6. 버킷이 아니라 period로 합쳐 서로 다른 한도를 소실·혼합한다

resolveStableRateLimits()는 seenPeriods를 "weekly" | "session" 두 값으로만 관리한다(codex-service.ts:231-251). 즉 서로 다른 limitId의 weekly 두 개를 동시에 보존할 수 없다.

latestRateLimits()도 동일하며 period 두 개를 얻으면 즉시 종료한다(275-290). 게다가 snapshots() 순서는 rate-limit 관측시각이 아니라 세션 updatedAt 순이다(jsonl-session-store.ts:870-873). 따라서 서로 다른 세션·시점의 session/weekly 값이 하나의 현재 상태처럼 합성될 수 있다.

renderer는 weekly 2개까지 보여줄 준비가 되어 있지만(app.ts:1253-1258), main resolver가 이미 weekly를 하나로 줄인다.

추가 원인 R7. 게이지가 renderer가 실제 표시 중인 세션 모델과 연결되지 않는다

main은 sessions[0] 모델로 rate를 선택한다(codex-service.ts:458-460). 반면 renderer는 사용자가 선택한 세션을 currentDisplaySession()으로 표시할 수 있다(app.ts:560-567). 그런데 게이지의 primaryRate()는 모델을 보지 않고 첫 weekly를 반환한다(521-523).

따라서 모델별 버킷이 존재하면 “화면에는 Spark 세션, 게이지에는 다른 세션 기준 값”도 가능하다.

2. C1~C5 수정안 및 §7 판단
C1 대체 — sparse 병합을 없애고 full read 단일 정본화

권고 구조는 다음 정도면 충분하다.

TypeScript
interface UsageRead {
  accountKey: string | null;
  rateLimits: RateLimitView[];
  observedAt: number;
}

requestUsageRefresh(
  reason: "initial" | "notification" | "rollout" | "poll" | "auth-change"
): Promise<void>;

account/rateLimits/updated는 payload를 적용하지 않고 requestUsageRefresh("notification")만 호출한다. in-flight singleflight + 짧은 coalescing을 둔다.

숫자 출처는 full read 하나로 만든다.

C2 수정 — accountId + credential stamp를 서로 다른 용도로 사용

accountId → SHA-256 전체값을 accountKey로 사용. 이것이 데이터 격리 키.

auth.json의 {exists,size,mtimeMs,ctimeMs,ino} → 변경 트리거만 사용. 내용은 읽지 않는다.

stamp 변화 즉시 기존 숫자를 checking으로 전환 → child recycle → full read.

새 accountKey !== 이전 accountKey이면 live/cache/history 전부 원자적으로 폐기.

같은 key이면 토큰 갱신으로 보고 기존 history를 유지한다.

accountId=null이면 계정 간 안전성이 없으므로 디스크 cache 사용 금지.

C3 수정 — 첫 read 전 캐시 숫자는 숨긴다

§7-1 권고는 “숨김”이다. 현재 계정을 모르는 상태에서 v2 cache의 accountKey가 맞는지 확인할 방법이 없기 때문이다.

첫 read가 성공해 현재 accountKey가 확인된 뒤에만 같은 key cache를 일시적 실패 fallback으로 사용한다. v1은 폐기.

C4 대체 — 롤아웃은 값 출처에서 완전히 제거

아래 3-0 전제가 맞다면 가장 깔끔하다.

JSONL token_count.rate_limits에서는 값 자체를 서비스로 넘기지 말고 새 rate-limit 레코드가 추가되었다는 시각만 hint로 전달한다. 그 hint가 full read를 촉발한다.

그러면 latestRateLimits() 및 롤아웃→cache/history 경로 자체를 제거할 수 있고 R3·R6 상당수가 함께 사라진다.

C5 수정 — 상태·복구만 최소 확장

usageStatus = live | cached | checking | unavailable 정도면 충분하다.

기존 게이지 자리에서:

확인 중 → …

사용 불가 → —

0% 남음 → 반드시 0%

cache → 숫자는 보여도 tooltip/작은 상태표식으로 stale임을 표시

rateLimitReachedType도 full-read parser에서 보존한다.

시작 backoff는 5s → 15s → 30s → 60s → 120s 상한 정도를 권고한다. 정상 steady-state polling은 그대로 5분 유지한다. RPC timeout은 child가 살아 있어도 한 번 recycle 후 재시도할 수 있게 한다.

§7 판단 5개
항목	권고	이유
1. 첫 read 전 cache	숨김	계정 확인 전에는 cross-account stale 숫자를 막을 수 없음
2. auth 변경	metadata 감지 → child recycle	기존 child가 새 credential을 reload한다는 보장이 없음
3. app-server	상주	게이지가 상시 기능이고 notification 채널도 유지해야 함
4. rollout	값 fallback 제거, read trigger만 유지	accountId 없는 값보다 서버 full read가 정본으로 안전
5. 다중 bucket	현재 표시 세션의 exact bucket → generic fallback	관계없는 “가장 급한 버킷”은 사용자 세션 사용량을 오표시할 수 있음

마지막 항목을 제대로 구현하려면 limitId/modelScope를 구조화해 보존하고 label 문자열을 다시 파싱하지 않는 편이 낫다.

3. 계정 전환 감지 설계
3-0. app-server 알림 전제

파일만으로 완전히 증명할 수는 없다. 노치 child가 다른 Codex Desktop app-server의 턴에서 발생한 account/rateLimits/updated를 공유받지 않는다는 app-server 내부 동작은 이 저장소에 없다. 따라서 이 부분은 추정이다.

다만 현재 구조상 노치는 자기 child stdout에 들어온 JSON-RPC 알림만 처리한다(app-server-client.ts:364-392). 다른 프로세스의 알림을 공유하는 코드가 전혀 없으므로, 사용자가 제시한 전제는 구조적으로 매우 타당하다.

그 전제를 채택하면 Desktop 턴으로 사용량이 바뀌었을 때 5분 safety poll 사이에 노치가 볼 수 있는 실질적인 로컬 신호는 **새 rollout token_count.rate_limits**다. 따라서 §7-4는 롤아웃을 값 출처가 아니라 즉시 full-read trigger로 사용하는 것을 권고한다.

계정 전환은 별도로 credential metadata 변화가 신호다.

가장 단순한 흐름은:

auth stamp 변경
  → 게이지 checking
  → app-server child recycle
  → account/rateLimits/read
  → accountKey 비교
  → 다른 계정: cache/history 폐기
  → 새 값 publish

새 상시 timer는 만들지 않는다. 기존 CodexService 1초 tick에 5초마다 한 번 비동기 stat을 얹고, 동시에 한 건만 실행한다. 임시 삭제/0-byte 같은 atomic-write 구간은 0.5~1초 one-shot 재확인 후 판단한다.

4. 엣지 케이스 목록
상황 · 기대 동작 · 시험
sparse Spark 알림만 수신 · 기존 generic을 덮지 않고 full read · 스텁 app-server
sparse generic 알림만 수신 · full read 후 두 bucket 복원 · 스텁
알림 100건/1초 · read 폭주 없이 coalesce · 단위
full read에 generic+Spark 2 bucket · 둘 다 보존 · 단위
일반 모델 세션 · generic weekly 선택 · 단위
Spark 세션 · Spark exact weekly 선택 · 단위
선택 세션 모델 ≠ primary 모델 · 선택 세션 기준 게이지 · 단위
Desktop 턴 rollout 발생 · 수 초 내 full read · 실측
시작 시 며칠 전 rollout 존재 · 숫자 source로 사용하지 않음 · 단위
첫 read 전 v2 cache 존재 · 숫자는 숨김 · 단위
cache v1/손상 JSON · 무시 · 단위
계정 A→B · A 값 즉시 checking, B read 뒤 표시 · 스텁+실측
동일 계정 token refresh · recycle 뒤 history 유지 · 스텁
auth 파일 atomic replace 중 일시 없음/0B · 성급한 logout 판정 안 함 · 단위
실제 logout · stale 숫자 제거 후 unavailable · 스텁
accountId=null · cross-run cache 사용 금지 · 스텁
child가 read 중 종료 · 요청 실패→recycle→복구 · 스텁
rate read timeout · 영구 5분 대기 없이 제한적 recycle/retry · 스텁
resetsAt 경과/시계 역행 · 만료값을 새 값으로 승격하지 않음 · 단위
remaining=0 또는 reachedType · —가 아니라 소진 상태 명확 표시 · 단위+renderer
5. 효율 시험 설계

**단위 계측(node --test)**에서는 clock·stat·spawn·RPC를 주입해 호출 횟수를 센다.

가상 idle 10분: initial + 기존 5분 safety read 외 추가 주기 read가 없어야 함.

auth stat: 기존 1초 tick에 얹되 분당 ≤12회(5초 간격).

rollout hint 100건/1초: 6초 동안 full read ≤2회.

sparse notification 100건: 동시에 RPC 여러 개 금지, in-flight 최대 1.

auth 변경 1회: child recycle 정확히 1회, account read 정확히 1회.

새 setInterval/재귀 polling chain: 0개. 기존 5분 rate poll과 기존 service/store tick 외 상시 루프 추가 금지.

실측은 수정 전·후 같은 release/debug 조건에서 각각 warm-up 30초 후 60초 측정한다. Windows Get-Process의 CPU 누적시간·handle 수와 child PID 수를 시작/끝에 기록한다.

통과 기준은 Electron main + app-server CPU 증가가 baseline 대비 10% 이내이면서 절대 증가분 0.3 CPU-second/60s 이하, app-server child 항상 1개 이하, handle 지속 증가 없음으로 둔다. 환경 편차가 크므로 절대 CPU만으로 PASS를 결정하지 않는다.

응답성은 10회 측정해 rollout rate-limit 레코드 기록→full read 완료 p95 ≤6초, auth metadata 변경→새 계정 값 표시 p95 ≤8초를 목표로 한다.

6. 구현 순서
Commit 1 — full read 정본화

parseAppServerRateLimitRead()가 accountId + 전체 bucket + reachedType을 반환하도록 변경. sparse updated는 값 적용 대신 full-read trigger로 전환하고 singleflight/coalescing 추가.

시험: 2-bucket full read, sparse 단일 bucket, 100건 burst, read timeout.

Commit 2 — source/cache 정리

accountKey 도입, cache v2 적용, 첫 identity 확인 전 cache 숨김. resolveStableRateLimits의 source 간 period 합성을 제거하고 한 snapshot 단위 우선순위로 변경. 롤아웃 숫자→cache/history 경로 제거.

시험: A/B account cache 격리, v1 폐기, stale rollout, period/bucket 혼합 방지.

Commit 3 — rollout trigger + account 전환

JSONL에서 rate_limits 새 레코드 시각만 hint로 전달. credential metadata stamp 확인, child recycle API, account 변경 시 live/cache/history 원자 초기화.

시험: rollout burst, A→B, 동일 계정 token refresh, logout, 임시 auth 파일 부재.

Commit 4 — renderer 게이지 의미 고정

모든 현재-account bucket을 보존하고 displaySession.model → exact → generic으로 weekly를 선택. checking/—/0%/cached를 기존 게이지 자리에서 구분한다.

시험: generic/Spark 전환, 선택 세션≠primary 세션, 0%, no-data.

Commit 5 — 복구·효율 가드

startup backoff 축소, timeout recycle 정책, 계측 테스트 추가. Claude /usage 경로는 회귀시험만 하고 기능 변경하지 않는다.

시험: 전체 node --test + 60초 idle 비교 + stub app-server 장애 시나리오.

핵심적으로는 “여러 값 출처를 영리하게 합치는 구조”보다 full app-server read = 유일한 숫자 정본, 나머지는 전부 read를 깨우는 신호로 축소하는 것이 이번 고장과 계정 전환 문제를 동시에 가장 많이 제거한다.