import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

test("starts Codex Notch through Explorer instead of attaching it to the launching terminal", async () => {
  const root = path.resolve(__dirname, "..", "..");
  const [launcher, packageJson] = await Promise.all([
    readFile(path.join(root, "scripts", "start-detached.ps1"), "utf8"),
    readFile(path.join(root, "package.json"), "utf8"),
  ]);
  const scripts = (JSON.parse(packageJson) as { scripts: Record<string, string> }).scripts;
  const start = scripts.start;

  assert.ok(start);
  assert.match(start, /start-detached\.ps1 -WithCodex/u);
  assert.equal(scripts["start:foreground"], "electron . --with-codex");
  assert.match(launcher, /New-Object -ComObject Shell\.Application/u);
  assert.match(launcher, /\.ShellExecute\(/u);
  assert.match(launcher, /--codex-notch-autostart/u);
  assert.match(launcher, /--with-codex/u);
  assert.doesNotMatch(launcher, /Start-Process/u);
});
