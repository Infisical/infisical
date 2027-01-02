/**
 * Fails when frontend code repeatedly reads a backend route that records an audit event on every read.
 * A page left open would then flood the customer's audit log.
 *
 * It follows the source with TypeScript's checker. It cannot see:
 * - a setTimeout that schedules itself again, or an effect that refetches in a loop
 * - audit events written by a queue job, a Fastify hook, or a service deeper than the handler that it cannot
 *   follow, such as one typed by an interface that no class or factory names
 * - a request that goes through a library other than apiRequest, axios or fetch
 * - a function that a library wrapped, such as debounce(refetch), or one passed to a timer that does more than
 *   call it
 *
 * It reports other calls it cannot follow in a query or a timer, such as invalidateQueries in a timer, as
 * unresolved. An audit event recorded only in a catch block or handler doesn't count.
 *
 * The baseline holds one line per known case. A known case that moved or changed still passes, one that is gone
 * fails until --update removes it, and --update never adds a new one.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Finding } from "./check-audited-polling-report";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const baselineName = "frontend/scripts/check-audited-polling-baseline.json";
const baselineFile = path.join(repoRoot, baselineName);
const update = process.argv.includes("--update");
const UPDATE = "npm run lint:audited-polling -- --update";

const ADVICE: Record<Finding["kind"], string> = {
  audited:
    "A page left open repeats these reads and floods the customer's audit log. Poll a small state route that records no audit event, and refetch the audited read only when that state changes. That refetch must read from the same database node as the state route (the primary), or a lagging replica answers with old data and nothing refetches again.",
  unresolved:
    "For a read this check cannot follow, request a literal /api/... URL in the queryFn next to the query, call refetch instead of invalidateQueries from a timer, and define the route's handler where the route is registered.",
  backend:
    "For a loop this check cannot read, loop over an object or array literal of routers, or register them one by one."
};

const fail = (message: string) => {
  console.error(message);
  process.exitCode = 1;
};

const run = async (baseline: string[] | undefined) => {
  const { checkAuditedPolling, EXCEPTION_FORMAT } = await import("./check-audited-polling-report");
  const { newCount, added, changed, gone, broken, warnings, accepted } = checkAuditedPolling({
    repoRoot,
    baseline,
    readText: (file) => readFileSync(file, "utf8")
  });

  warnings.forEach((warning) => console.warn(`Warning: ${warning}`));
  broken.forEach(fail);
  added.forEach(({ file, line, message }) => fail(`${file}:${line}  ${message}`));
  if (newCount)
    fail(
      [
        `\n${newCount} new case(s) that are not in the baseline.${added.length > newCount ? " Some of the lines above are known, but look the same as a new one." : ""}`,
        ...[...new Set(added.map(({ kind }) => ADVICE[kind]))],
        "The rule is in frontend/AGENTS.md, under React Query Global Defaults.",
        `Only when this is acceptable, add this above the line: ${EXCEPTION_FORMAT}`
      ].join("\n")
    );
  if (update) {
    writeFileSync(baselineFile, `${JSON.stringify(accepted, null, 2)}\n`);
    console.log(
      `Baseline written: ${accepted.length} known case(s)${newCount ? ", without the new ones above" : ""}.`
    );
    return;
  }
  if (changed.length)
    console.log(
      `Known cases that moved or changed. To record them, run ${UPDATE}\n${changed.join("\n")}`
    );
  if (gone.length)
    fail(`Known cases that are gone. To remove them, run ${UPDATE}\n${gone.join("\n")}`);
  if (!process.exitCode)
    console.log(`Audited polling check passes: ${accepted.length} known case(s) in the baseline.`);
};

const readBaseline = () => {
  if (!existsSync(baselineFile)) {
    if (update) return undefined;
    fail(
      `${baselineName} is missing. Restore it from main, or run ${UPDATE} to record every case.`
    );
    return null;
  }
  try {
    return JSON.parse(readFileSync(baselineFile, "utf8")) as string[];
  } catch {
    fail(
      `${baselineName} is not valid JSON, usually because of a merge conflict. Keep the version from main, then run ${UPDATE}`
    );
    return null;
  }
};

const explain = (error: Error) => {
  if (error.name === "CheckError") return error.message;
  const [frame] = error.stack?.match(/^\s+at .*$/m) ?? [];
  const cause = /typescript|\bts\.|\bchecker\./.test(`${error.message} ${frame}`)
    ? "TypeScript's unstable API (typescript/unstable/*) no longer does what this check expects. If typescript was just upgraded, start with"
    : "This is a bug in the check. Start with";
  return `${error.stack}\n\n${cause} frontend/scripts/check-audited-polling-eval.ts.`;
};

const baseline = readBaseline();
if (baseline !== null) run(baseline).catch((error: Error) => fail(explain(error)));
