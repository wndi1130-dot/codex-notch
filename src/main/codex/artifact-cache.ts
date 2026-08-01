import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ArtifactView } from "../../shared/contracts";

const CACHE_VERSION = 2;
const MAX_CACHED_ARTIFACTS = 200;

export interface ArtifactCacheStore {
  load(): ArtifactView[];
  save(artifacts: ArtifactView[]): void;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function artifactKey(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === "win32" ? normalized.toLocaleLowerCase("en-US") : normalized;
}

function parseArtifact(value: unknown): ArtifactView | null {
  const artifact = asObject(value);
  if (
    !artifact ||
    typeof artifact.path !== "string" ||
    !path.isAbsolute(artifact.path) ||
    typeof artifact.name !== "string" ||
    typeof artifact.relativePath !== "string" ||
    !["declared", "created", "changed"].includes(String(artifact.source))
  ) return null;
  const updatedAt = asNumber(artifact.updatedAt);
  const size = artifact.size === null ? null : asNumber(artifact.size);
  if (updatedAt === null || (artifact.size !== null && size === null)) return null;
  return {
    path: path.normalize(artifact.path),
    name: artifact.name,
    relativePath: artifact.relativePath,
    source: artifact.source as ArtifactView["source"],
    updatedAt,
    size,
    exists: artifact.exists === true,
  };
}

function refreshArtifact(artifact: ArtifactView): ArtifactView {
  try {
    const info = statSync(artifact.path);
    if (!info.isFile()) return { ...artifact, exists: false, size: null };
    return {
      ...artifact,
      updatedAt: Math.max(artifact.updatedAt, info.mtimeMs),
      size: info.size,
      exists: true,
    };
  } catch {
    return { ...artifact, exists: false, size: null };
  }
}

function artifactSignature(artifacts: ArtifactView[]): string {
  return JSON.stringify(
    artifacts.map((artifact) => [artifact.path, artifact.updatedAt, artifact.size, artifact.exists]),
  );
}

export function mergeArtifactHistory(
  retained: ArtifactView[],
  observed: ArtifactView[],
): ArtifactView[] {
  const merged = new Map<string, ArtifactView>();
  for (const artifact of retained) merged.set(artifactKey(artifact.path), { ...artifact });
  for (const artifact of observed) {
    const key = artifactKey(artifact.path);
    const previous = merged.get(key);
    merged.set(key, {
      ...artifact,
      source: previous && artifactSourcePriority(previous.source) > artifactSourcePriority(artifact.source)
        ? previous.source
        : artifact.source,
      updatedAt: Math.max(artifact.updatedAt, previous?.updatedAt ?? 0),
    });
  }
  return [...merged.values()]
    .sort((left, right) => right.updatedAt - left.updatedAt || left.name.localeCompare(right.name))
    .slice(0, MAX_CACHED_ARTIFACTS);
}

function artifactSourcePriority(source: ArtifactView["source"]): number {
  return source === "declared" ? 2 : source === "created" ? 1 : 0;
}

export class ArtifactCache implements ArtifactCacheStore {
  readonly #filePath: string;

  constructor(filePath = path.join(os.homedir(), ".codex", "codex-notch-artifacts.json")) {
    this.#filePath = filePath;
  }

  load(): ArtifactView[] {
    try {
      const payload = asObject(JSON.parse(readFileSync(this.#filePath, "utf8")));
      if (payload?.version !== CACHE_VERSION) return [];
      const rawArtifacts = Array.isArray(payload.artifacts) ? payload.artifacts : [];
      const parsed = mergeArtifactHistory(
        [],
        rawArtifacts
          .map(parseArtifact)
          .filter((artifact): artifact is ArtifactView => artifact !== null),
      );
      const refreshed = mergeArtifactHistory([], parsed.map(refreshArtifact));
      if (artifactSignature(refreshed) !== artifactSignature(parsed)) this.save(refreshed);
      return refreshed;
    } catch {
      return [];
    }
  }

  save(artifacts: ArtifactView[]): void {
    if (!artifacts.length) return;
    const temporaryPath = `${this.#filePath}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(this.#filePath), { recursive: true });
      writeFileSync(temporaryPath, JSON.stringify({
        version: CACHE_VERSION,
        updatedAt: Date.now(),
        artifacts: artifacts.slice(0, MAX_CACHED_ARTIFACTS),
      }), { encoding: "utf8", mode: 0o600 });
      try {
        renameSync(temporaryPath, this.#filePath);
      } catch {
        rmSync(this.#filePath, { force: true });
        renameSync(temporaryPath, this.#filePath);
      }
    } catch {
      try {
        rmSync(temporaryPath, { force: true });
      } catch {
        // Artifact persistence is best-effort and must never take down the notch.
      }
    }
  }
}
