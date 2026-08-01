import { spawn } from "node:child_process";
import { access, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const isWindows = process.platform === "win32";

async function isFile(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function findVersionedExecutables(root) {
  const found = [];
  let entries = [];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return found;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(root, entry.name, isWindows ? "codex.exe" : "codex");
    if (await isFile(candidate)) {
      const info = await stat(candidate);
      found.push({ path: candidate, modifiedAt: info.mtimeMs });
    }
  }
  return found;
}

async function resolveCodexExecutable() {
  const candidates = [];
  if (process.env.CODEX_EXECUTABLE && (await isFile(process.env.CODEX_EXECUTABLE))) {
    candidates.push({ path: process.env.CODEX_EXECUTABLE, modifiedAt: Number.MAX_SAFE_INTEGER });
  }

  if (isWindows) {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    candidates.push(...(await findVersionedExecutables(path.join(localAppData, "OpenAI", "Codex", "bin"))));

  }

  candidates.sort((left, right) => right.modifiedAt - left.modifiedAt);
  return candidates[0]?.path ?? "codex";
}

const executable = await resolveCodexExecutable();
const requestedThreadId = process.argv.find((argument) => argument.startsWith("--thread-id="))?.slice(12) ?? null;
const requestedThreadPath = process.argv.find((argument) => argument.startsWith("--thread-path="))?.slice(14) ?? null;
const shouldResumeThread = process.argv.includes("--resume-thread");
const resumeOnly = process.argv.includes("--resume-only");
const child = spawn(executable, ["app-server"], {
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});

const pending = new Map();
let requestId = 0;
let stderrSeen = false;

child.stderr.on("data", () => {
  stderrSeen = true;
});

const lines = readline.createInterface({ input: child.stdout });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof message.id === "number" && pending.has(message.id)) {
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message ?? "app-server request failed"));
    else entry.resolve(message.result);
  }
});

function send(message) {
  child.stdin.write(`${JSON.stringify(message)}\n`);
}

function request(method, params = {}) {
  const id = ++requestId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out`));
    }, 30_000);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    send({ id, method, params });
  });
}

try {
  const initialized = await request("initialize", {
    clientInfo: { name: "codex_notch_probe", title: "Codex Notch Probe", version: "0.1.0" },
    capabilities: { experimentalApi: true },
  });
  send({ method: "initialized", params: {} });

  const threads = resumeOnly
    ? { data: [], nextCursor: null }
    : await request("thread/list", {
        cursor: null,
        limit: 50,
        sortKey: "updated_at",
        sortDirection: "desc",
      });
  const models = resumeOnly
    ? { data: [] }
    : await request("model/list", {
        cursor: null,
        limit: 100,
      includeHidden: false,
    });
  let account = null;
  let accountReadError = null;
  if (!resumeOnly) {
    try {
      account = await request("account/read", { refreshToken: false });
    } catch (error) {
      accountReadError = error instanceof Error ? error.message : String(error);
    }
  }
  let requestedThread = null;
  let requestedThreadError = null;
  let resumedThread = null;
  let resumedThreadError = null;
  if (requestedThreadId) {
    if (!resumeOnly) {
      try {
        requestedThread = await request("thread/read", {
          threadId: requestedThreadId,
          includeTurns: false,
        });
      } catch (error) {
        requestedThreadError = error instanceof Error ? error.message : String(error);
      }
    }
    if (shouldResumeThread) {
      try {
        resumedThread = await request("thread/resume", {
          threadId: requestedThreadId,
          ...(requestedThreadPath ? { path: requestedThreadPath } : {}),
        });
      } catch (error) {
        resumedThreadError = error instanceof Error ? error.message : String(error);
      }
    }
  }
  let rateLimits = null;
  let rateLimitSource = "app-server";
  if (!resumeOnly) {
    try {
      rateLimits = await request("account/rateLimits/read", {});
    } catch (error) {
      if (error instanceof Error && error.message.includes("authentication required")) {
        rateLimitSource = "jsonl-fallback";
      } else {
        throw error;
      }
    }
  }

  const statusCounts = {};
  for (const thread of threads?.data ?? []) {
    const type = thread?.status?.type ?? "unknown";
    statusCounts[type] = (statusCounts[type] ?? 0) + 1;
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        executableKind: executable.includes("AppData\\Local\\OpenAI\\Codex\\bin") ? "desktop-managed" : "fallback",
        platformFamily: initialized?.platformFamily ?? null,
        threadCount: threads?.data?.length ?? 0,
        statusCounts,
        hasNextCursor: Boolean(threads?.nextCursor),
        models: (models?.data ?? []).map((model) => ({
          id: model?.id ?? model?.model ?? null,
          displayName: model?.displayName ?? null,
          isDefault: model?.isDefault === true,
          defaultReasoningEffort: model?.defaultReasoningEffort ?? null,
          efforts: (model?.supportedReasoningEfforts ?? []).map((effort) => effort?.reasoningEffort),
        })),
        requestedThreadId,
        requestedThreadPath,
        requestedThreadFound: Boolean(requestedThread?.thread),
        requestedThreadStatus: requestedThread?.thread?.status?.type ?? null,
        requestedThreadError,
        resumedThreadFound: Boolean(resumedThread?.thread),
        resumedThreadStatus: resumedThread?.thread?.status?.type ?? null,
        resumedThreadError,
        rateLimitBuckets: Object.keys(rateLimits?.rateLimitsByLimitId ?? {}),
        hasLegacyRateLimit: Boolean(rateLimits?.rateLimits),
        rateLimitSource,
        accountType: account?.account?.type ?? null,
        accountPlanType: account?.account?.planType ?? null,
        requiresOpenaiAuth: account?.requiresOpenaiAuth ?? null,
        accountReadError,
        stderrSeen,
      },
      null,
      2,
    ),
  );
} finally {
  child.stdin.end();
  const stopTimer = setTimeout(() => child.kill(), 1_000);
  child.once("exit", () => clearTimeout(stopTimer));
}
