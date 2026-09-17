검토 결과

중요 · src/main/codex/app-server-client.ts:315-340, 349-359 · 계정 A로 노치 turn 실행 중 auth가 B로 바뀌면 CodexService는 값을 숨기지만, recycle()은 #recyclePending=true만 하고 기존 자식을 유지합니다. 이때 이미 예약된 #signalTimer, 5분 poll, 또는 새 rate-limit 알림이 old child에 full read를 보내면 A의 rate-limits가 다시 emit되어 B로 전환한 상태에서 A 게이지가 재노출될 수 있습니다. 현재 시험은 “turn 중 recycle 지연”만 검증하고 이 중간 read를 검증하지 않습니다. · 고칠 방법: recycle pending 진입 즉시 signal timer를 취소하고 usage read를 보류하며, credential generation을 두어 recycle 요청 이전 generation에서 끝난 read 결과는 emit하지 않도록 해야 합니다. auth change → active turn → old-child notification/poll → old read 응답 시험 추가.

중요 · src/main/codex/instruction-controller.ts:71-83, codex-service.ts:385-393 · 성공한 사용량 read 뒤 App Server가 사용량 read가 없는 유휴 시점에 종료되면 transport-error만 처리되고 setUsageError()가 호출되지 않습니다. 따라서 #liveRead와 usageStatus=live가 그대로 남아 옛 게이지가 정상 실시간 값처럼 보일 수 있습니다. 특히 과거 instruction이 있으면 transport 오류가 thread 상태에만 붙어 renderer의 전역 transportError조차 설정되지 않을 수 있습니다(app.ts:2007-2013). · 고칠 방법: 실제 transport loss도 service에 usage error로 전달해 기존 값은 cached로 낮추고, 성공적인 재연결/read 때 transport 오류 상태도 명시적으로 해제하는 시험을 추가합니다.

중요 · src/main/codex/codex-service.ts:213-227, src/renderer/app.ts:384-395 · 04_judgment.md:16의 채택 규칙은 표시 모델 exact → generic인데 구현은 exact → sameBase → generic입니다. 예를 들어 표시 모델이 gpt-5.6-luna이고 exact 버킷은 없지만 GPT-5.6-Codex와 generic 버킷이 있으면 generic이 아니라 같은 base의 모델 전용 버킷을 선택합니다. 잘못된 한도를 표시할 가능성이 있습니다. · 고칠 방법: 두 중복 selector에서 sameBase fallback을 제거하고 exact 없음 + same-base specific 있음 + generic 있음 회귀시험을 둡니다.

중요 · src/renderer/app.ts:1445-1455 · full read 자체는 성공해 usageStatus=live인데 표시 모델에 맞는 주간 버킷이 없으면 hasGauge=false이고, 코드상 live도 …로 표시됩니다. 즉 “확인 완료했지만 해당 한도 없음”이 영구적인 ‘확인 중’으로 보일 수 있습니다. exact→generic 수정 후에도 generic 자체가 없는 계정에서 발생합니다. · 고칠 방법: 성공한 read에서 선택 가능한 weekly rate가 없으면 —/사용 불가로 표시하거나, account read 상태와 bucket-selection 상태를 분리합니다. 해당 renderer 시험이 현재 없습니다.

경미(추측) · src/main/notifier.ts:188-193, 246-303 · generic rate ID가 계정/플랜 전환으로 사라지는 경우 #rates와 #resetTimers의 사라진 key를 정리하지 않습니다. 이전 계정의 reset timer가 남아 나중에 오래된 “충전 완료” 알림을 낼 수 있고 key가 계속 달라지면 누적됩니다. 실제 계정 간 limit ID가 항상 동일한지는 읽은 자료만으로 확인할 수 없습니다. · 고칠 방법: 매 snapshot마다 vendor별 현재 rate key 집합과 비교해 사라진 rate state/timer를 정리합니다.

시험 검토

usage-refresh.test.ts의 부분 payload 미적용, 100건 single-flight 합치기, answered error 무재시작, recycle 중 in-flight 처리, turn 보호, 첫 캐시 숨김, A→B 교체, 로그아웃, auth 2회 확인은 해당 주장 자체를 실제로 검사합니다.

다만 중요한 누락은 ① 위 auth-change/old-child read 경쟁, ② idle transport loss 뒤 게이지 stale 전환, ③ exact→generic 규칙, ④ live read인데 적합한 weekly bucket 없음, ⑤ 10초 지연 signal이 실제로 나중에 read되는지와 dispose/recycle 시 timer 취소, ⑥ 실제 JSONL을 파싱해 record timestamp가 rateLimitsAt이 되는 회귀시험입니다. 현재 rollout 시험(usage-refresh.test.ts:278-292)은 fake store에 rateLimitsAt을 직접 넣으므로 원래의 “현재 시각 기록” 버그를 재현할 수 없습니다. 구현 자체는 jsonl-session-store.ts:478, 543-548에서 실제 recordTime()을 사용해 수정되어 있습니다.

부분 알림 덮어쓰기 방지: 문제없음. sparse notification은 숫자로 사용하지 않습니다.
기본 backoff/recycle 구조: 문제없음. 다만 5→15→30→60→120 전체 단계 시험은 없음.
효율: 채택 설계대로 signal read는 10초 하한, 정기 read는 5분이며 별도 무제한 조회 루프는 보이지 않습니다.
05_results의 npm test 124개 통과와 CPU 실측: 읽기 전용 조건 때문에 이번 검토에서 재실행하지 않았으며 문서 기록으로만 확인했습니다.