# 코덱스 노치 사용량 고장 — 1차 설계 (리드, 2026-09-17)

표기: **[확인]** = 이 세션에서 실측·코드로 확인 · **[가설]** = 아직 재현 못 함

## 0. 증상 (사용자 보고)
- 사용량 게이지가 안 뜬다.
- 코덱스 계정을 바꾸면 사용량도 바뀌어야 하는데 안 바뀌거나 안 뜬다.
- 그 밖의 오류가 많고 최적화가 안 돼 있다.

## 1. 재현 결과

### 1.1 실제 app-server 응답 [확인]
새 `codex app-server`(0.154.0-alpha.6.2, 노치가 쓰는 것과 같은 exe)로 `account/read`·`account/rateLimits/read` 호출(571ms). 원본: 스크래치 `probe-rl.json`(이메일·accountId 가림).
- 계정: chatgpt, `prolite`.
- `rateLimitsByLimitId` 에 **버킷 2개**:
  - `codex` (limitName null): primary = **주간 창(10080분) 98% 사용**, secondary null. 5시간 창 없음.
  - `codex_bengalfox` ("GPT-5.3-Codex-Spark"): primary 5시간 0%, secondary 주간 0%.
- 응답 최상위에 `accountId` 있음. 스냅샷마다 `planType`, `rateLimitReachedType`.
- 롤아웃 `token_count.rate_limits` 도 같은 `codex` 버킷(98%)을 싣지만 **계정 식별자는 없다**(plan_type 만).

### 1.2 클로드 사용량 [확인]
`claude -p /usage …` 가 `Current session: 41%`, `Current week (all models): 47%`, `Current week (Fable): 4%` 를 찍는다. 파서 정규식과 형식이 맞는다(단위 시험으로 재확인 예정). 클로드 경로는 이번 고장의 주원인이 아니다.

### 1.3 렌더러 [확인]
- 접힌 노치 게이지는 **주간 버킷만** 쓴다(`app.ts:521 primaryRate`).
- 주간 값이 없으면 `hasGauge=false` → 숫자 숨김, 회색 액체 → 사용자 눈에는 "먹통". 98% 사용이면 2% 액체로 거의 빈 통이 된다. **"값 없음"과 "거의 다 씀"이 겉보기에 비슷하다.**

### 1.4 노치 실행 상태 [확인]
- 설치본 빌드 08-17 07:20(미커밋 변경 08-17 07:17~19 포함). 실행 pid 14568(09-16 16:01). 노치가 띄운 app-server 자식 pid 19644 는 그때부터 재시작 없음.
- `auth.json` 마지막 변경 09-16 00:41(노치 시작 전).
- 캐시 `~/.codex/codex-notch-rate-limits.json`: `Codex · weekly` 98%, **계정 키 없음**.
- `runtime.json` 은 pid 8976·하트비트 09-07 — 현재 인스턴스가 마커를 한 번도 안 썼다(별도 결함).

## 2. 원인 (우선순위)

### R1. 부분 알림이 실시간 값을 통째로 덮는다 [코드 확인, 발현 가설]
- `account/rateLimits/updated` 는 스키마상 **sparse** — 버킷 하나(`params.rateLimits`)만 오고 "직전 read 에 병합하거나 다시 읽어라"고 명시.
- 노치는 `parseAppServerRateLimits(params)` → `setLiveRateLimits` 로 **통째 교체**(`app-server-client.ts:388-391`, `codex-service.ts:357`).
- 이 계정은 버킷이 2개다. Spark 버킷 알림 하나가 오면 live 에 Spark 만 남고, 일반 모델 세션에서는 `selectRateLimitsForModel` 이 빈 배열 → 게이지가 캐시·롤아웃으로 추락하거나(아래 R2·R3 오염 경로) 사라진다.

### R2. 계정 전환을 모른다 [코드 확인, 발현 가설]
- 노치의 app-server 자식은 노치가 꺼질 때까지 재시작하지 않고 `auth.json` 변경을 보지 않는다. 자식이 파일을 다시 읽는지는 미확인 → 설계는 이 동작을 **가정하지 않는다**.
- 디스크 캐시·롤아웃 사용량에 계정 키가 없다. 새 계정 실시간 값이 늦거나 실패하면 옛 계정 주간 값이 리셋까지(최대 7일) 보인다.
- 스키마에 이미 있는 것: 응답 `accountId`, `account/read`, `account/updated` 알림. 노치는 셋 다 안 쓴다.

### R3. 롤아웃 사용량에 "지금" 도장을 찍는다 [코드 확인]
- `codex-service.ts:463` `{ rateLimits: parsedRateLimits, observedAt: now }`. 며칠 전·다른 계정 롤아웃 값이 새 관측처럼 캐시(`#rememberWeeklyRates`)와 소진 예측 이력(`#recordRateHistory`)에 들어간다.

### R4. 실패가 안 보이고 복구가 느리다 [코드 확인]
- 시작 실패 백오프 1→2→4→8→15분, 폴링 5분.
- 폴링 실패는 "마지막 지시 스레드의 오류"로만 뜬다. 게이지에는 이유가 안 보인다.
- 텔레메트리는 렌더러의 모델 목록 요청에 묶여 시작한다(`instruction-controller.ts:156`).

### R5. 부수 [확인]
- 런타임 마커 미기록(§1.4).
- 사용량 0~2%·100% 도달(`rateLimitReachedType`) 표시가 따로 없다.

## 3. 설계 원칙
1. **계정이 사용량의 1차 키.** 실시간 값은 응답 `accountId` 의 해시(`accountKey`)를 달고, 캐시도 같은 키일 때만 쓴다.
2. **도장은 실제 관측 시각만.**
3. **실시간이 정본**, 캐시는 같은 계정의 짧은 공백 메우기, 롤아웃은 마지막 폴백.
4. 자격 증명 파일 내용은 읽지 않는다. `auth.json` 은 stat(mtime·size)만.
5. 새 상시 루프 없음. 기존 1초 틱에 얹는다.
6. "값 없음"·"확인 중"·"소진"을 화면에서 구분한다.

## 4. 변경안

### C1. 부분 알림 병합 (R1)
- live 상태를 `Map<limitId, RateLimitSnapshot>` 으로 보관. read 응답은 전체 교체, `updated` 알림은 해당 limitId 만 병합(null 창은 "모름"이지 "지움"이 아님).
- 병합할 직전 read 가 없으면 즉시 read 1회(합치기 2초).

### C2. 계정 추적 (R2)
- 매 read 의 `accountId` → `accountKey = sha256(accountId)` 앞 16자. 이전과 다르면 **계정 전환**: live·캐시·이력 초기화, 롤아웃 폴백은 전환 시각 이후 레코드만.
- `account/updated` 알림 → 즉시 read.
- `auth.json` stat: 기존 1초 틱 10번에 1번. mtime·size 가 바뀌면 3초 디바운스 뒤 app-server 자식을 **재시작**하고 read. 자식이 파일을 다시 읽는지에 기대지 않는다. 토큰 갱신도 mtime 을 바꾸지만 드물고(일 단위) 재시작은 1초 미만이라 비용이 작다. accountId 가 같으면 초기화는 안 한다.
- `accountId` 가 null 인 응답(API 키 모드 등): 계정 키 "unknown" 으로 두고 캐시는 쓰지 않는다.

### C3. 캐시 v2 (R2)
- `{version:2, accountKey, observedAt, rateLimits}`. v1 은 버린다.
- 시작 직후 첫 read 전: 캐시를 "확인 중" 상태로 보여주고, read 가 다른 계정을 말하면 즉시 버린다. (판단 항목 §7-1)

### C4. 롤아웃 도장 정직화 (R3)
- 스토어가 rate_limits 레코드 타임스탬프를 같이 돌려준다. 그 시각으로 도장.
- 롤아웃 값은 캐시·이력에 쓰지 않는다(계정 식별 불가). live 가 없을 때 표시 폴백으로만, 30분 이내 레코드만.

### C5. 상태 가시화·복구 (R4, R5)
- 스냅샷에 `usageStatus: { state: "live" | "cached" | "checking" | "unavailable", reason: string | null, accountSwitchedAt: number | null }`.
- 렌더러: 숫자 자리에 상태가 `live` 가 아니면 작은 표시(예: 숫자 뒤 흐린 점, 없음이면 `—`). 새 패널·버튼 없음.
- 100% 도달·`rateLimitReachedType` 은 게이지 색 band 로 표시.
- 텔레메트리를 모델 목록 요청과 분리해 앱 시작 3초 뒤 시작.
- 시작 실패 백오프 상한 15분 → 2분(30초·60초·120초). 연속 read 실패 3회면 자식 재시작.

### C6. 뒤로 미룸
- 런타임 마커 미기록은 사용량 작업 뒤 별건으로 본다.
- 08-17 미커밋 변경(마커 하트비트·창 가드)은 건드리지 않고 이번 diff 와 파일 단위로 구분해 보고한다.

## 5. 검증 계획
- **단위**: 부분 알림 병합(다른 버킷 알림이 주간을 안 지움), 계정 전환 초기화, 캐시 v2 계정 불일치 폐기·v1 폐기, 롤아웃 도장·30분 컷, 백오프 표, `accountId` null, 클로드 `/usage` 3줄 파싱.
- **엣지**: auth.json 없음·잠김·쓰는 중(크기 0), 로그아웃(`account: null`), 같은 계정 토큰 갱신(재시작하되 값 유지), 시계 역행, 캐시 손상, 리셋 시각 경과, app-server exe 없음, 알림 폭주(1초 100건), 100% 도달.
- **실측**: 노치 디버그 기동(`start:debug`) → `gpt-5.6-luna` 최소 턴 1회(98% 계정이라 1턴만) → `updated` 알림·게이지 반영 CDP 확인. 계정 전환 재현은 사용자 계정 조작이 필요해 가짜 app-server(스텁)로 대체.
- **효율**: `measure:idle` 60초 전후 비교, app-server 자식 수, 노치 메인 프로세스 CPU.

## 6. 진행 제약
- COS `multiAgent.allowUnattributedCalls: false`(다른 세션이 실사용 점검 동안 끈 값) → 전용 프로필에서 COS 로컬 도구가 막힌다. 설계 검토 라운드는 설계문·코드 발췌를 본문에 넣어 COS 없이 보내고, 코드 단계에서 COS 를 다시 확인한다.

## 7. 판단 항목 (웹 보강설계와 대조)
1. 첫 read 전 캐시 표시(보여주고 교정) vs 숨김.
2. auth.json 변경 시 자식 재시작 vs accountId 폴링만.
3. app-server 상주 vs 읽을 때만 기동.
4. 롤아웃 폴백 유지 vs 제거.
5. 버킷 2개 이상일 때 접힌 게이지가 무엇을 보여줄지(현재 세션 모델 버킷 vs 가장 급한 버킷).
