import { cp, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = resolve(root, "dist", "src", "renderer");

await mkdir(output, { recursive: true });
for (const file of [
  "index.html",
  "styles.css",
  "codex-logo.png",
  "openai-sans-regular.woff2",
  "openai-sans-medium.woff2",
]) {
  await cp(resolve(root, "src", "renderer", file), resolve(output, file));
}
