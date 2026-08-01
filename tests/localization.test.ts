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
  assert.match(renderer, /접기·펼치기 상태 로직을 다듬는 중/);
  assert.match(renderer, /상위 작업으로 이동/);
  assert.match(renderer, /주간 활동량/);
  assert.match(renderer, /세션 활동량/);
  assert.match(attention, /명령 승인 필요/);
  assert.match(notifier, /한도 충전 완료/);
});
