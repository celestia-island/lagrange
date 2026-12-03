// The demo type gate (SPEC §3.1): `vue-tsc --noEmit -p tsconfig.demos.json`
// over the generated example modules, with every diagnostic reported against
// the demo it belongs to. Split out of `scripts/build-demos.ts` so the output
// parsing — the part that turns a wall of compiler text into
// "tsxKey + file:line + error" — has an executing gate.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { basename } from "node:path";

export interface TypecheckDiagnostic {
  /** File as the compiler printed it (usually relative to the package root). */
  file: string;
  line: number;
  column: number;
  /** `TS2339`. */
  code: string;
  message: string;
}

/** `path(line,col): error TS1234: message` — the `--pretty false` shape. */
const DIAGNOSTIC = /^(.+?)\((\d+),(\d+)\): (?:error|warning) (TS\d+): (.*)$/;

/** Parse `vue-tsc --pretty false` output. A diagnostic's indented
 *  continuation lines ("The expected type comes from…") join its message. */
export function parseTypecheckOutput(output: string): TypecheckDiagnostic[] {
  const out: TypecheckDiagnostic[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const match = DIAGNOSTIC.exec(rawLine);
    if (match) {
      out.push({
        file: match[1]!.replace(/\\/g, "/"),
        line: Number(match[2]),
        column: Number(match[3]),
        code: match[4]!,
        message: match[5]!,
      });
      continue;
    }
    const last = out[out.length - 1];
    // Continuation lines are indented; a blank line ends the diagnostic.
    if (last && /^\s+\S/.test(rawLine)) {
      last.message += `\n${rawLine.trim()}`;
    }
  }
  return out;
}

export interface TypecheckRun {
  diagnostics: TypecheckDiagnostic[];
  /** Raw compiler output, for the case the process failed without a
   *  parsable diagnostic (a crash, a missing config). */
  raw: string;
  /** `true` when the gate is red: diagnostics, or a non-zero exit we could
   *  not account for. */
  failed: boolean;
}

export interface TypecheckOptions {
  /** Working directory for the run: the package root (`tsconfig.demos.json`
   *  and `node_modules` resolve from it). */
  pkgRoot: string;
  /** Path of the vue-tsc launcher to run with `process.execPath`. */
  vueTscBin: string;
  /** Config file name, relative to `pkgRoot`. */
  config?: string;
}

export function runTypecheck(opts: TypecheckOptions): TypecheckRun {
  const { pkgRoot, vueTscBin, config = "tsconfig.demos.json" } = opts;
  const result = spawnSync(
    process.execPath,
    ["--max-old-space-size=4096", vueTscBin, "--noEmit", "--pretty", "false", "-p", config],
    { cwd: pkgRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  const raw = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const diagnostics = parseTypecheckOutput(raw);
  return {
    diagnostics,
    raw,
    failed: diagnostics.length > 0 || (result.status !== 0 && raw.length === 0) || result.error !== undefined,
  };
}

/** Locate the vue-tsc launcher of THIS package's install. Resolved through
 *  Node's resolver rather than `PATH`: the script runs under plain `node`,
 *  never through a package-manager task (a symlinked worktree's `pnpm exec`
 *  would touch the shared install — `_ledger/toolchain-pnpm.md`). */
export function resolveVueTscBin(fromUrl: string): string {
  return createRequire(fromUrl).resolve("vue-tsc/bin/vue-tsc.js");
}

/** The demo key a diagnostic's file belongs to, or null for any other file
 *  (the registry itself, a type file). */
export function keyOfDemoFile(file: string): string | null {
  const base = basename(file);
  const match = /^([0-9a-f]{16})\.tsx$/.exec(base);
  return match ? match[1]! : null;
}
