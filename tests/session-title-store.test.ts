import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionTitleStore } from "../src/main/codex/session-title-store";

test("uses the latest valid Codex sidebar title and refreshes when the index changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-notch-titles-"));
  const indexPath = path.join(root, "session_index.jsonl");
  const threadId = "019fa6ce-9c15-7193-bc3b-6392929dc91a";
  try {
    await writeFile(
      indexPath,
      [
        "not-json",
        JSON.stringify({ id: threadId, thread_name: "  이전   이름  " }),
        JSON.stringify({ id: threadId, thread_name: "윈도우용 Codex\n노치 만들기" }),
        JSON.stringify({ id: "empty", thread_name: "   " }),
      ].join("\n"),
      "utf8",
    );
    const store = new SessionTitleStore(indexPath);
    const first = await store.titles();
    assert.equal(first.get(threadId), "윈도우용 Codex 노치 만들기");
    assert.equal(first.has("empty"), false);

    await writeFile(
      indexPath,
      `${JSON.stringify({ id: threadId, thread_name: "실시간으로 바뀐 작업 이름" })}\n`,
      "utf8",
    );
    const refreshed = await store.titles();
    assert.equal(refreshed.get(threadId), "실시간으로 바뀐 작업 이름");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
