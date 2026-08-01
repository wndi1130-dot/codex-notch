import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

test("ships Korean labels for the detailed drawer and notifications", async () => {
  const rendererRoot = path.resolve(__dirname, "..", "src", "renderer");
  const mainRoot = path.resolve(__dirname, "..", "src", "main");
  const [html, renderer, attention, notifier] = await Promise.all([
    readFile(path.join(rendererRoot, "index.html"), "utf8"),
    readFile(path.join(rendererRoot, "app.js"), "utf8"),
    readFile(path.join(mainRoot, "codex", "attention.js"), "utf8"),
    readFile(path.join(mainRoot, "notifier.js"), "utf8"),
  ]);

  for (const label of [
    "작업 구조",
    "본작업",
    "현재 작업",
    "계획",
    "변경 내역",
    "간단 지시",
    "진행 중인 계획 없음",
    "지시는 선택한 작업으로 전송",
    "종료",
  ]) {
    assert.match(html, new RegExp(label));
  }
  assert.doesNotMatch(html, /LIVE TASKS|Active sessions|CURRENT SIGNAL|No active plan|CHANGESET|Quit/);
  assert.match(renderer, /명령 실행/);
  // The footer names the agent the drawer is actually driving.
  assert.match(renderer, /지시는 선택한 Claude 작업의 다음 턴으로/);
  assert.match(renderer, /지시는 선택한 Codex 작업으로 전송/);
  assert.match(renderer, /상위 작업으로 이동/);
  assert.match(renderer, /주간 활동량/);
  assert.match(renderer, /세션 활동량/);
  assert.match(attention, /명령 승인 필요/);
  assert.match(notifier, /한도 충전 완료/);
});

test("shows the agent's own activity text instead of assembling Korean from it", async () => {
  const rendererRoot = path.resolve(__dirname, "..", "src", "renderer");
  const renderer = await readFile(path.join(rendererRoot, "app.js"), "utf8");

  // Only fixed identifiers are translated; prose is trimmed, never rebuilt.
  assert.match(renderer, /function shortenActivityText\(/);
  assert.match(renderer, /PHASE_LABELS\[text\.toLowerCase\(\)\] \?\? shortenActivityText\(text\)/);
  assert.doesNotMatch(renderer, /ACTIVITY_PREFIXES|ACTIVITY_TERM_LABELS|ACTIVITY_TEXT_LABELS/);

  // An unknown object used to collapse the line into a phrase that said nothing,
  // and the last stop was one constant. Neither may come back.
  assert.doesNotMatch(renderer, /Codex 작업 진행 중/);
  assert.doesNotMatch(renderer, /현재 작업을 (?:검토|계획|다듬|점검|확인|구현|검증)/);
  assert.doesNotMatch(renderer, /현재 (?:화면|자료)을/);
  // Wording from the session that built this app was baked into the table.
  assert.doesNotMatch(renderer, /Recapturing final visual output|접기·펼치기 상태 로직/);
});

test("labels the new limit, attribution and silence readouts in Korean", async () => {
  const rendererRoot = path.resolve(__dirname, "..", "src", "renderer");
  const [html, renderer] = await Promise.all([
    readFile(path.join(rendererRoot, "index.html"), "utf8"),
    readFile(path.join(rendererRoot, "app.js"), "utf8"),
  ]);

  // An exhaustion time is extrapolated from the observed burn rate, so every
  // branch has to keep saying so.
  assert.match(renderer, /function formatExhaustEstimate\(/);
  for (const branch of [/곧 소진 예상/, /분 내 소진 예상/, /시간 내 소진 예상/, /\$\{weekdayPartLabel\(exhaustsAt\)\} 소진 예상/]) {
    assert.match(renderer, branch);
  }
  assert.equal(
    renderer.match(/소진/gu)?.length ?? 0,
    renderer.match(/소진 예상/gu)?.length ?? 0,
    "every exhaustion phrase has to stay marked as an estimate",
  );

  // Silence is the only thing the transcript shows. Claiming an approval is
  // waiting was wrong: no local signal carries that.
  assert.match(renderer, /function formatStallText\(/);
  assert.match(renderer, /분째 조용함/);
  assert.doesNotMatch(renderer, /승인 대기|응답 대기 중입니다/);

  assert.match(html, /id="usage-card"[\s\S]*토큰 귀속[\s\S]*id="usage-list"/);
  assert.match(html, /id="stall-note"/);
});
