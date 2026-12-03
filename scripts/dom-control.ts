#!/usr/bin/env bun
/**
 * `bun run test:dom:control` — the negative control for the DOM suite.
 *
 * A control that cannot reach the hazard reads as a clean bill of health. tUnit's
 * first control broke a synchronous mirror and the proof PASSED, because the only
 * path it exercised was a slider burst whose commit lands 400ms later, by which
 * time the store has flushed and the trap cannot bite. So every defect in the
 * `DEFECTS` table declares the code `path` it travels and the EXACT named set of
 * tests it reddens.
 *
 * Two traps for whoever adds a defect to that table:
 *
 * A multi-line `find` has to match its target's own line endings — PropEditor.tsx
 * is CRLF and LayoutEditor.tsx is LF, and two anchors matched nothing because of
 * it. And a defect's blast radius can far exceed the file it was planted in:
 * `spread-arity-verbatim` reddens most of the suite, because the Solid 1 `spread`
 * arity bug throws inside a render effect and Solid 2 halts the reactive graph for
 * the whole PROCESS, so files that never import lucide-solid go red too. Declare
 * the radius you measured, not the one you expect.
 *
 * Exit codes
 *
 *   0  every defect reddened exactly what it declared, the drill fired, and the
 *      baseline is green
 *   1  a defect reddened the wrong set, or nothing
 *   2  the control could not run, which is NOT a pass
 */

import { resolve } from "node:path";
import { DOM_CONTROL_DEFECTS } from "../client/web/tests/_defects.ts";

const ROOT = resolve(import.meta.dir, "..");
const WEB = resolve(ROOT, "client", "web");

interface Run {
  exitCode: number;
  output: string;
  /** Every `(fail) …` line's test name, trimmed of bun's timing suffix. */
  failures: string[];
}

// Files are passed in a fixed order rather than as `tests`: bun walks the directory
// alphabetically on Windows but in readdir order on Linux, and a process-wide halt
// (spread-arity-verbatim) reddens whatever runs after it, so its radius was 70 on a
// Windows checkout and 76 in a Linux container for the same commit.
const SUITE = [...new Bun.Glob("*.test.{ts,tsx}").scanSync({ cwd: resolve(WEB, "tests") })]
  .sort()
  .map((file) => `./tests/${file}`);

// A failing expect on a happy-dom node prints the node's whole object graph: 125 MB in
// 2.6M lines for no-blur-commit on Linux (3.7 KB on Windows). Buffering that through
// spawnSync, toString and matchAll took this process to 2.7 GB and the CI runner's 3 GB
// cap OOM-killed it. So only the lines read below are kept, plus a head for diagnostics.
const KEEP = /^\(fail\) |PLANTED DOM_CONTROL=|matched 0 time\(s\)|is not a known defect/;
const HEAD = 4000;

async function runSuite(env: Record<string, string> = {}): Promise<Run> {
  const proc = Bun.spawn(["bun", "test", "--conditions=browser", ...SUITE], {
    cwd: WEB,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const kept: string[] = [];
  let head = "";
  const read = async (stream: ReadableStream<Uint8Array>) => {
    let rest = "";
    for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
      if (head.length < HEAD) head += chunk.slice(0, HEAD - head.length);
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) if (KEEP.test(line)) kept.push(line);
    }
    if (KEEP.test(rest)) kept.push(rest);
  };
  await Promise.all([read(proc.stdout), read(proc.stderr)]);
  const exitCode = await proc.exited;
  const output = `${head}\n...\n${kept.join("\n")}`;
  // Deduped on the full path: bun 1.4.5 repeats every `(fail)` line in an end-of-run
  // summary (1.4.6 does not), which doubled every measured radius on CI and the gate.
  // Read from `kept` only: the head can end mid-line and invent a truncated test name.
  const failed = new Set(
    [...kept.join("\n").matchAll(/^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/gm)].map((m) => m[1]!.trim())
  );
  // bun prints `describe > describe > test`; the table declares the leaf name.
  const failures = [...failed].map((name) => name.split(" > ").pop()!.trim());
  return { exitCode, output, failures };
}

let bad = 0;
const say = (ok: boolean, line: string) => {
  console.log(`${ok ? "PASS" : "FAIL"} ${line}`);
  if (!ok) bad++;
};

// 0. The baseline must be GREEN: a suite that is already failing reddens the
// named tests whatever is planted.
{
  const base = await runSuite();
  say(base.exitCode === 0, `baseline is green (exit ${base.exitCode})`);
  if (base.exitCode !== 0) {
    console.error(base.output);
    console.error(
      "control: THE BASELINE IS RED, so nothing below can be attributed to a " +
        "planted defect. Fix the suite first."
    );
    process.exit(2);
  }
}

// 1. The broken-gate drill. `drill-cannot-match`'s `find` is not in the file, so
// the preload MUST throw rather than hand the suite an unpatched module.
{
  const drill = await runSuite({ DOM_CONTROL: "drill-cannot-match" });
  const refused = drill.exitCode !== 0 && /matched 0 time\(s\)/.test(drill.output);
  say(refused, "broken-gate drill: an unmatchable substitution REFUSES to run");
  if (!refused) console.error(drill.output.slice(0, 4000));
}

// 2. An unknown name is refused rather than silently ignored
{
  const unknown = await runSuite({ DOM_CONTROL: "no-such-defect" });
  const refused = unknown.exitCode !== 0 && /is not a known defect/.test(unknown.output);
  say(refused, "an unknown DOM_CONTROL name REFUSES to run");
}

// 3. Each real defect reddens EXACTLY what it declares
for (const [name, defect] of Object.entries(DOM_CONTROL_DEFECTS)) {
  if (defect.reddens.length === 0) continue; // the drill, handled above
  const run = await runSuite({ DOM_CONTROL: name });

  // A file the suite never imports cannot be patched, and a green control then
  // reads as "the defect did not matter" when it means "never applied". The
  // preload prints this line; a global cannot be read across the process boundary.
  const planted = run.output.includes(`PLANTED DOM_CONTROL=${name} in ${defect.file}`);
  say(planted, `${name}: the defect was planted in ${defect.file}`);

  const expected = new Set(defect.reddens);
  const actual = new Set(run.failures);
  const missing = [...expected].filter((t) => !actual.has(t));
  const extra = [...actual].filter((t) => !expected.has(t));

  say(
    run.exitCode !== 0,
    `${name}: the suite goes RED (exit ${run.exitCode}) — path: ${defect.path}`
  );
  say(missing.length === 0, `${name}: reddens all ${expected.size} declared test(s)`);
  if (missing.length) console.error(`  missing: ${JSON.stringify(missing, null, 2)}`);
  say(
    run.failures.length === defect.total,
    `${name}: blast radius is ${defect.total} test(s), measured ${run.failures.length}`
  );
  if (run.failures.length !== defect.total) {
    console.error(`  all failures: ${JSON.stringify(run.failures, null, 2)}`);
  }
  // `extra` is the complement of `reddens`, not the declaration. It used to print
  // as "declared blast radius", which sent an investigation at the wrong defect: a
  // PASSING `export-unconfirmed` line (6 === 6) carrying "(declared blast radius:
  // 5)" was taken for the failure, while the real one was `spread-arity-verbatim`.
  if (extra.length) console.log(`  (also red, not named in reddens: ${extra.length})`);
}

console.log(
  bad === 0
    ? "\ncontrol: all checks passed. Note what this does and does not mean — see this file's header."
    : `\ncontrol: ${bad} check(s) failed.`
);
process.exit(bad === 0 ? 0 : 1);
