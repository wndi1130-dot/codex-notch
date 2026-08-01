import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

test("keeps the sandboxed renderer free of CommonJS runtime calls", async () => {
  const rendererPath = path.resolve(__dirname, "..", "src", "renderer", "app.js");
  const rendererSource = await readFile(rendererPath, "utf8");

  assert.doesNotMatch(rendererSource, /\brequire\s*\(/);
  assert.doesNotMatch(rendererSource, /\bexports\b/);
  assert.doesNotMatch(rendererSource, /openThread\(session\.threadId\)/);
  assert.match(rendererSource, /openThread\(session\.openThreadId/);
  assert.match(rendererSource, /sessionsRenderKey/);
  assert.match(rendererSource, /scheduleRender/);
  assert.match(rendererSource, /로컬 미리보기/);
});
