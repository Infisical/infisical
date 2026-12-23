/**
 * Fails when frontend code repeatedly reads a backend route that records an audit event on every read.
 * A page left open would then flood the customer's audit log.
 *
 * It follows the source with TypeScript's checker, so it cannot see:
 * - a setTimeout that schedules itself again, or an effect that refetches in a loop
 * - which query a timer refreshes through invalidateQueries, which it reports as unresolved
 * - audit events written by a queue job, a Fastify hook, or a service it cannot follow: one typed by an
 *   interface that no class names in `implements`, or a function passed in at run time
 *
 * Run with --update to rewrite the baseline after a known case moved or was fixed.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Finding } from "./check-audited-polling-report";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const baselineFile = path.join(import.meta.dirname, "check-audited-polling-baseline.json");
const update = process.argv.includes("--update");

const ADVICE: Record<Finding["kind"], string> = {
  audited:
    "A page left open repeats these reads and floods the customer's audit log. Poll a small state route that records no audit event, and refetch the audited read only when that state changes. That refetch must read from the same database node as the state route (the primary), or a lagging replica answers with old data and nothing refetches again.",
  unresolved:
    "For a read this check cannot follow, request a literal /api/... URL in the queryFn next to the query, and define the route's handler where the route is registered.",
  backend:
    "For a loop this check cannot read, loop over an object or array literal of routers, or register them one by one."
};

const run = async () => {
  const { checkAuditedPolling, EXCEPTION_FORMAT } = await import("./check-audited-polling-report");
  const recorded = existsSync(baselineFile);
  if (!recorded && !update)
    throw new Error("The baseline is missing. Run with --update to record it.");
  const { added, moved, gone, broken, expired, current } = checkAuditedPolling({
    repoRoot,
    baseline: recorded ? JSON.parse(readFileSync(baselineFile, "utf8")) : [],
    readText: (file) => readFileSync(file, "utf8")
  });

  expired.forEach((exception) =>
    console.warn(`Warning: ${exception}. Fix the polling or renew it.`)
  );
  if (broken.length || (recorded && added.length)) {
    broken.forEach((exception) => console.error(exception));
    added.forEach(({ file, line, message }) => console.error(`${file}:${line}  ${message}`));
    if (added.length)
      console.error(
        [
          `\n${added.length} finding(s) that are not in the baseline.`,
          ...[...new Set(added.map(({ kind }) => ADVICE[kind]))],
          "The rule is in frontend/AGENTS.md, under React Query Global Defaults.",
          `Only when this is acceptable, add this above the line: ${EXCEPTION_FORMAT}`
        ].join("\n")
      );
    process.exitCode = 1;
    return;
  }
  if (update) {
    writeFileSync(baselineFile, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`Baseline written: ${current.length} known case(s).`);
    return;
  }
  if (moved.length)
    console.log(`Moved since the baseline, run with --update to record it:\n${moved.join("\n")}`);
  if (gone.length)
    console.log(`Gone since the baseline, run with --update to lock it in:\n${gone.join("\n")}`);
  console.log(`Audited polling check passes: ${current.length} known case(s) in the baseline.`);
};

run().catch((error: unknown) => {
  console.error(error);
  console.error(
    "\nThe audited polling check could not run. It uses TypeScript's unstable API (typescript/unstable/*), which any TypeScript release can change. If typescript was just upgraded, start with frontend/scripts/check-audited-polling-eval.ts."
  );
  process.exitCode = 1;
});
