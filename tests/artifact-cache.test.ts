import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ArtifactCache,
  mergeArtifactHistory,
} from "../src/main/codex/artifact-cache";
import type { ArtifactView } from "../src/shared/contracts";

function artifact(filePath: string, updatedAt: number, exists = true): ArtifactView {
  return {
    path: filePath,
    name: path.basename(filePath),
    relativePath: path.basename(filePath),
    source: "declared",
    updatedAt,
    size: exists ? 5 : null,
    exists,
  };
}

test("de-duplicates retained artifacts and lets a live observation update state", () => {
  const filePath = path.resolve("C:/work/output/report.pdf");
  const retained = artifact(filePath, 100, true);
  const observed = { ...artifact(filePath, 200, false), relativePath: "outputs/report.pdf" };
  const merged = mergeArtifactHistory([retained], [observed]);

  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.updatedAt, 200);
  assert.equal(merged[0]?.exists, false);
  assert.equal(merged[0]?.relativePath, "outputs/report.pdf");
});

test("persists artifacts across cache instances and refreshes file metadata on load", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "codex-notch-artifact-cache-"));
  const cachePath = path.join(temporaryRoot, "artifacts.json");
  const artifactPath = path.join(temporaryRoot, "result.txt");
  try {
    await writeFile(artifactPath, "first", "utf8");
    const firstTime = new Date("2026-07-28T03:00:00.000Z");
    await utimes(artifactPath, firstTime, firstTime);
    new ArtifactCache(cachePath).save([artifact(artifactPath, firstTime.getTime())]);

    const afterRestart = new ArtifactCache(cachePath).load();
    assert.equal(afterRestart.length, 1);
    assert.equal(afterRestart[0]?.exists, true);
    assert.equal(afterRestart[0]?.size, 5);
    assert.equal(afterRestart[0]?.updatedAt, firstTime.getTime());

    await writeFile(artifactPath, "second version", "utf8");
    const secondTime = new Date("2026-07-28T04:00:00.000Z");
    await utimes(artifactPath, secondTime, secondTime);
    const updated = new ArtifactCache(cachePath).load();
    assert.equal(updated[0]?.size, 14);
    assert.equal(updated[0]?.updatedAt, secondTime.getTime());

    await rm(artifactPath, { force: true });
    const missing = new ArtifactCache(cachePath).load();
    assert.equal(missing.length, 1);
    assert.equal(missing[0]?.exists, false);
    assert.equal(missing[0]?.size, null);
    assert.equal(missing[0]?.updatedAt, secondTime.getTime());
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("ignores a corrupt artifact ledger", async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "codex-notch-artifact-corrupt-"));
  const cachePath = path.join(temporaryRoot, "artifacts.json");
  try {
    await writeFile(cachePath, "not-json", "utf8");
    assert.deepEqual(new ArtifactCache(cachePath).load(), []);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});
