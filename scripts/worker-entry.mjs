#!/usr/bin/env node
/**
 * Production worker entry — runs the TypeScript worker via tsx.
 * Fly process: `node /app/scripts/worker-entry.mjs`
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const worker = path.join(here, "worker.ts");
// The standalone worker runs outside Next.js. Add React's server condition so
// the `server-only` marker resolves to its no-op server entry instead of the
// package's intentional client-import error.
const child = spawn(process.execPath, ["--conditions=react-server", "--import", "tsx", worker], {
  stdio: "inherit",
  env: process.env,
  cwd: path.join(here, ".."),
});
child.on("exit", (code) => process.exit(code ?? 1));

for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>child.kill(signal));
