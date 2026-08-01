import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
  eligibleArtifactObservations,
  findAccessibleArtifact,
} from "../src/main/codex/codex-service";
import type { ArtifactView, SessionProgress } from "../src/shared/contracts";

function sessionWithArtifact(filePath: string, exists = true): SessionProgress {
  return {
    threadId: "019fa6ce-9c15-7193-bc3b-6392929dc91a",
    title: "artifact-session",
    cwdLabel: "artifact-session",
    mode: "idle",
    phase: "Ready",
    detail: "Task complete",
    model: "gpt-5.6-sol",
    effort: "high",
    startedAt: null,
    updatedAt: Date.now(),
    completedAt: null,
    plan: [],
    diff: { added: 0, removed: 0, files: 0 },
    artifacts: [{
      path: filePath,
      name: path.basename(filePath),
      relativePath: path.basename(filePath),
      source: "declared",
      updatedAt: Date.now(),
      size: exists ? 128 : null,
      exists,
    }],
    attention: null,
    origin: "desktop",
    parentThreadId: null,
    access: "direct",
    openThreadId: "019fa6ce-9c15-7193-bc3b-6392929dc91a",
    subagents: [],
    timeline: [],
    contextUsed: null,
    tokensUsed: null,
    stalledSince: null,
  };
}

test("allows only an existing artifact from the current visible snapshot", () => {
  const artifactPath = path.resolve("C:/work/output/report.pdf");
  const session = sessionWithArtifact(artifactPath);
  const artifacts = session.artifacts;

  assert.equal(findAccessibleArtifact(artifacts, artifactPath)?.path, artifactPath);
  assert.equal(findAccessibleArtifact(artifacts, path.resolve("C:/work/private.txt")), null);
  assert.equal(findAccessibleArtifact(artifacts, "relative/report.pdf"), null);
  assert.equal(findAccessibleArtifact(sessionWithArtifact(artifactPath, false).artifacts, artifactPath), null);
});

test("keeps declared outputs and deliverables without duplicating ordinary source changes", () => {
  const view = (
    filePath: string,
    source: ArtifactView["source"],
    updatedAt: number,
  ): ArtifactView => ({
    path: filePath,
    name: path.basename(filePath),
    relativePath: path.basename(filePath),
    source,
    updatedAt,
    size: 10,
    exists: true,
  });
  const report = path.resolve("C:/work/output/report.pdf");
  const retained = [view(report, "declared", 100)];
  const observed = [
    view(report, "changed", 200),
    view(path.resolve("C:/work/src/app.ts"), "changed", 200),
    view(path.resolve("C:/work/src/new.ts"), "created", 200),
    view(path.resolve("C:/work/output/new-report.pdf"), "created", 200),
    view(path.resolve("C:/work/src/linked.ts"), "declared", 200),
  ];

  assert.deepEqual(
    eligibleArtifactObservations(retained, observed).map((artifact) => artifact.name),
    ["report.pdf", "new-report.pdf", "linked.ts"],
  );
});
