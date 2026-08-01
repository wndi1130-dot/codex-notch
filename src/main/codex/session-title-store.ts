import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_TITLE_LENGTH = 96;

export interface SessionTitleLookup {
  titles(): Promise<ReadonlyMap<string, string>>;
}

function compactTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const compacted = value.replace(/\s+/gu, " ").trim();
  if (!compacted) return null;
  return compacted.slice(0, MAX_TITLE_LENGTH);
}

export class SessionTitleStore implements SessionTitleLookup {
  readonly #filePath: string;
  #signature = "";
  #cached = new Map<string, string>();

  constructor(filePath = path.join(os.homedir(), ".codex", "session_index.jsonl")) {
    this.#filePath = filePath;
  }

  async titles(): Promise<ReadonlyMap<string, string>> {
    try {
      const info = await stat(this.#filePath);
      const signature = `${info.mtimeMs}:${info.size}`;
      if (signature === this.#signature) return this.#cached;

      const next = new Map<string, string>();
      const content = await readFile(this.#filePath, "utf8");
      for (const line of content.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
          const id = typeof entry.id === "string" ? entry.id.trim() : "";
          const title = compactTitle(entry.thread_name);
          if (id && title) next.set(id, title);
        } catch {
          // The index is append-only and can briefly end with a partial JSON line.
        }
      }
      this.#cached = next;
      this.#signature = signature;
    } catch {
      // Keep the last good index when Codex is updating or replacing the file.
    }
    return this.#cached;
  }
}
