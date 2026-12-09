import { execFileSync } from "node:child_process";
import { copyFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = path.resolve(root, "dist");
if (path.relative(root, output) !== "dist") throw new Error(`Unexpected build output: ${output}`);
await rm(output, { recursive: true, force: true });
execFileSync(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), "-p", path.join(root, "tsconfig.json")], {
  cwd: root, stdio: "inherit", windowsHide: true
});
await copyFile(path.join(root, "src/source/cuda_embedding_worker.py"), path.join(output, "source/cuda_embedding_worker.py"));
