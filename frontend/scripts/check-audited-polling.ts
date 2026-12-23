import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { API } from "typescript/unstable/sync";

import type { Parts } from "./check-audited-polling-eval";
import {
  collectPolledReads,
  type PolledRead,
  type PollMode
} from "./check-audited-polling-queries";
import { collectReadRoutes, type ReadMethod, type ReadRoute } from "./check-audited-polling-routes";

const BASELINE_FILE = "scripts/check-audited-polling-baseline.json";
const SCAN_STATE_FILE = "src/hooks/api/pkiDiscovery/scan-state.ts";
const EXCEPTION_MARKER = "audited-polling-ignore";
const EXCEPTION =
  /audited-polling-ignore\s+--\s+(\S.*?)\s*\(expires (\d{4}-\d{2}-\d{2}), approved by ([^)]*\S[^)]*)\)/;

export type Finding = {
  file: string;
  line: number;
  query: string;
  /** What identifies the case inside its query, so moving code within a file keeps it known. */
  detail: string;
} & (
  | { kind: "audited"; mode: PollMode; endpoint: string; events: readonly string[]; source: string }
  | { kind: "unresolved" }
);

/** Known cases: file and query name, then each case with the audit events or reason recorded. */
export type Baseline = {
  audited: Record<string, Record<string, string[]>>;
  unresolved: Record<string, string[]>;
};

export type Report = {
  /** Findings that are not in the baseline or under a valid exception. */
  added: Finding[];
  /** Exceptions that are expired or missing their reason, date or approver. */
  brokenExceptions: string[];
  /** Baseline entries and exceptions that no longer match anything. */
  stale: string[];
  current: Baseline;
};

type UrlSegment = { text: string } | { hole: string; options?: readonly string[] };

const HOLE = "\u0000";

/** Splits a URL into path segments, dropping its query string. */
const toSegments = (url: Parts) => {
  const holes: Exclude<Parts[number], string>[] = [];
  const text = url
    .map((part) => {
      if (typeof part === "string") return part;
      holes.push(part);
      return HOLE;
    })
    .join("")
    .split("?")[0];
  let used = 0;
  return text
    .split("/")
    .filter(Boolean)
    .map((segment): UrlSegment => {
      const own = holes.slice(used, used + segment.split(HOLE).length - 1);
      used += own.length;
      if (!own.length) return { text: segment };
      if (segment === HOLE) return own[0];
      return { text: segment.replace(new RegExp(`${HOLE}$`), "") };
    });
};

/** How closely a route fits a URL, or undefined when it cannot serve it. */
const fit = (route: readonly string[], url: readonly UrlSegment[]) => {
  const open = route.at(-1) === "*";
  if (open ? url.length < route.length - 1 : url.length !== route.length) return undefined;
  let score = 0;
  for (let index = 0; index < route.length; index += 1) {
    const segment = route[index];
    const part = url[index];
    if (segment === "*") break;
    if (segment.startsWith(":")) score += "text" in part ? 1 : 2;
    else if ("text" in part) {
      if (part.text !== segment) return undefined;
      score += 3;
    } else if (part.options) {
      if (!part.options.includes(segment)) return undefined;
      score += 3;
    }
  }
  return score;
};

const routesFor = (
  routes: readonly ReadRoute[],
  method: ReadMethod,
  url: readonly UrlSegment[]
) => {
  const fits = routes.flatMap((route) => {
    const score = route.method === method ? fit(route.segments, url) : undefined;
    return score === undefined ? [] : [{ route, score }];
  });
  const best = Math.max(...fits.map(({ score }) => score));
  return fits.filter(({ score }) => score === best).map(({ route }) => route);
};

const describe = (segments: readonly UrlSegment[]) =>
  `/${segments.map((part) => ("text" in part ? part.text : `:${part.hole}`)).join("/")}`;

const toFindings = (reads: readonly PolledRead[], routes: readonly ReadRoute[]): Finding[] => {
  const findings = new Map<string, Finding>();
  const add = (finding: Finding) => {
    const key = `${finding.kind} ${finding.file} ${finding.query} ${finding.detail}`;
    const known = findings.get(key);
    if (known?.kind === "audited" && finding.kind === "audited")
      findings.set(key, {
        ...known,
        events: [...new Set([...known.events, ...finding.events])].sort()
      });
    else if (!known) findings.set(key, finding);
  };
  reads.forEach(({ mode, file, query, line, request }) => {
    const at = { file, query, line };
    if ("unresolved" in request) {
      add({ ...at, kind: "unresolved", detail: request.unresolved });
      return;
    }
    const [start] = request.url;
    if (typeof start === "string" && /^https?:\/\//.test(start)) return;
    const segments = toSegments(request.url);
    const endpoint = `${request.method} ${describe(segments)}`;
    const matches = routesFor(routes, request.method, segments);
    if (!matches.length) {
      add({ ...at, kind: "unresolved", detail: `no backend route was found for ${endpoint}` });
      return;
    }
    matches.forEach((route) => {
      const events = route.auditEvents();
      if (events.length)
        add({
          ...at,
          kind: "audited",
          detail: `${mode} ${endpoint}`,
          mode,
          endpoint,
          events,
          source: route.source
        });
    });
  });
  return [...findings.values()];
};

const keyOf = (finding: Finding) => `${finding.file}#${finding.query}`;

/** The events of a finding the baseline does not hold. A query that polls may also accept an interval. */
const newEvents = (finding: Finding & { kind: "audited" }, baseline: Baseline) => {
  const known = baseline.audited[keyOf(finding)] ?? {};
  const events = [
    ...(known[finding.detail] ?? []),
    ...(finding.mode === "accepts" ? (known[`polls ${finding.endpoint}`] ?? []) : [])
  ];
  return finding.events.filter((event) => !events.includes(event));
};

const toBaseline = (findings: readonly Finding[]): Baseline => {
  const baseline: Baseline = { audited: {}, unresolved: {} };
  [...findings]
    .sort((a, b) => keyOf(a).localeCompare(keyOf(b)) || a.detail.localeCompare(b.detail))
    .forEach((finding) => {
      const key = keyOf(finding);
      if (finding.kind === "audited") {
        baseline.audited[key] ??= {};
        baseline.audited[key][finding.detail] = [...finding.events];
      } else {
        baseline.unresolved[key] ??= [];
        baseline.unresolved[key].push(finding.detail);
      }
    });
  return baseline;
};

const staleEntries = (baseline: Baseline, current: Baseline) => [
  ...Object.entries(baseline.audited).flatMap(([key, cases]) =>
    Object.entries(cases).flatMap(([detail, events]) =>
      events
        .filter((event) => !current.audited[key]?.[detail]?.includes(event))
        .map((event) => `${key}: ${detail} (${event})`)
    )
  ),
  ...Object.entries(baseline.unresolved).flatMap(([key, reasons]) =>
    reasons
      .filter((reason) => !current.unresolved[key]?.includes(reason))
      .map((reason) => `${key}: ${reason}`)
  )
];

type Exception = { file: string; from: number; to: number; problem?: string };

const exceptionProblem = (expires: string | undefined, today: string) => {
  if (!expires)
    return `needs a reason, an expiry date and an approver: // ${EXCEPTION_MARKER} -- <reason> (expires YYYY-MM-DD, approved by <name>)`;
  if (Number.isNaN(Date.parse(expires)))
    return `has an expiry date that does not exist: ${expires}`;
  return expires < today
    ? `expired on ${expires}. Fix the polling, or have it approved again with a new date`
    : undefined;
};

/** Exceptions in a file, each covering its comment and the line after it. */
const exceptionsIn = (file: string, text: string, today: string): Exception[] => {
  const lines = text.split("\n");
  return lines.flatMap((line, index) => {
    if (!line.includes(EXCEPTION_MARKER)) return [];
    let to = index;
    let comment = line.slice(line.indexOf(EXCEPTION_MARKER));
    if (/^\s*\/\//.test(line)) {
      while (/^\s*\/\//.test(lines[to + 1] ?? "")) {
        to += 1;
        comment += ` ${lines[to].replace(/^\s*\/\/\s*/, "")}`;
      }
      to += 1;
    }
    const [, , expires] = comment.match(EXCEPTION) ?? [];
    const problem = exceptionProblem(expires, today);
    return [{ file, from: index + 1, to: to + 1, problem }];
  });
};

export const checkAuditedPolling = ({
  repoRoot,
  baseline,
  today = new Date().toISOString().slice(0, 10)
}: {
  repoRoot: string;
  baseline: Baseline;
  today?: string;
}): Report => {
  const frontendRoot = path.join(repoRoot, "frontend");
  const backendRoot = path.join(repoRoot, "backend");
  const texts = new Map<string, string>();
  const readText = (file: string) => {
    const text = texts.get(file) ?? readFileSync(file, "utf8");
    texts.set(file, text);
    return text;
  };
  const api = new API({ cwd: frontendRoot });
  let findings: Finding[];
  try {
    const configs = [
      path.join(frontendRoot, "tsconfig.app.json"),
      path.join(backendRoot, "tsconfig.json")
    ];
    const snapshot = api.updateSnapshot({ openProjects: configs });
    const [frontend, backend] = configs.map((config) => {
      const project = snapshot.getProject(config);
      if (!project) throw new Error(`TypeScript could not open ${config}.`);
      return project;
    });
    const { routes, problems } = collectReadRoutes(backend, backendRoot);
    findings = [
      ...toFindings(collectPolledReads(frontend, frontendRoot, readText), routes),
      ...problems.map(({ file, line, reason }) => ({
        kind: "unresolved" as const,
        file: `../backend/${file}`,
        line,
        query: "routes",
        detail: reason
      }))
    ];
  } finally {
    api.close();
  }

  const exceptions = [...texts].flatMap(([file, text]) =>
    text.includes(EXCEPTION_MARKER)
      ? exceptionsIn(path.relative(frontendRoot, file), text, today)
      : []
  );
  const used = new Set<Exception>();
  const open = findings.filter((finding) => {
    const covering = exceptions.filter(
      ({ file, from, to }) => file === finding.file && finding.line >= from && finding.line <= to
    );
    covering.forEach((exception) => used.add(exception));
    return !covering.length;
  });
  const current = toBaseline(open);
  return {
    added: open.filter((finding) =>
      finding.kind === "audited"
        ? newEvents(finding, baseline).length
        : !baseline.unresolved[keyOf(finding)]?.includes(finding.detail)
    ),
    brokenExceptions: exceptions.flatMap(({ file, from, problem }) =>
      problem ? [`${file}:${from}  this ${EXCEPTION_MARKER} ${problem}.`] : []
    ),
    stale: [
      ...staleEntries(baseline, current),
      ...exceptions
        .filter((exception) => !exception.problem && !used.has(exception))
        .map(({ file, from }) => `${file}:${from}: ${EXCEPTION_MARKER} covers nothing`)
    ],
    current
  };
};

const EXPLAIN: Record<PollMode, string> = {
  polls: "polls",
  accepts: "lets any caller set refetchInterval and reads",
  timer: "repeats on a timer"
};

export const formatFinding = (finding: Finding) => {
  const at = `${finding.file}:${finding.line}  ${finding.query}`;
  return finding.kind === "audited"
    ? `${at} ${EXPLAIN[finding.mode]} ${finding.endpoint}, which records ${finding.events.join(", ")} on every read (backend/${finding.source}).`
    : `${at} can repeat, but this check cannot tell which route it reads: ${finding.detail}.`;
};

export const adviceFor = (added: readonly Finding[], hasExample: boolean) => {
  const audited = added.filter((finding) => finding.kind === "audited");
  const example = hasExample
    ? ` Copy useWatchPkiDiscoveryScans in frontend/${SCAN_STATE_FILE}.`
    : "";
  return [
    ...(audited.length
      ? [
          `A page left open repeats these reads and floods the customer's audit log. Poll a small state route that records no audit event, and refetch the audited read only when that state changes. That refetch must read from the same database node as the state route (the primary), or a lagging replica answers with old data and nothing refetches again.${example}`
        ]
      : []),
    ...(audited.some((finding) => finding.mode === "accepts")
      ? [
          "If no caller needs to poll the hook, leave refetchInterval out of the options it accepts instead."
        ]
      : []),
    ...(audited.length < added.length
      ? [
          "For a read this check cannot follow, request a literal /api/... URL in the queryFn, next to the query."
        ]
      : []),
    `Only when the repeated event is acceptable, add this above the line: // ${EXCEPTION_MARKER} -- <reason> (expires YYYY-MM-DD, approved by <name>)`
  ].join("\n");
};

const run = () => {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const baselinePath = path.join(repoRoot, "frontend", BASELINE_FILE);
  const update = process.argv.includes("--update");
  const write = (baseline: Baseline) =>
    writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  const recorded = existsSync(baselinePath);
  if (!recorded && !update) {
    console.error(`${BASELINE_FILE} is missing. Run with --update to record it.`);
    process.exitCode = 1;
    return;
  }
  const baseline: Baseline = recorded
    ? JSON.parse(readFileSync(baselinePath, "utf8"))
    : { audited: {}, unresolved: {} };
  const { added, brokenExceptions, stale, current } = checkAuditedPolling({ repoRoot, baseline });

  if (brokenExceptions.length || (recorded && added.length)) {
    brokenExceptions.forEach((problem) => console.error(problem));
    added.forEach((finding) => console.error(formatFinding(finding)));
    if (added.length) {
      const hasExample = existsSync(path.join(repoRoot, "frontend", SCAN_STATE_FILE));
      console.error(
        `\n${added.length} polled read(s) above the baseline. Fix them; the baseline only shrinks.\n${adviceFor(added, hasExample)}`
      );
    }
    process.exitCode = 1;
    return;
  }
  const known =
    Object.values(current.audited).flatMap((cases) => Object.keys(cases)).length +
    Object.values(current.unresolved).flat().length;
  if (update) {
    write(current);
    console.log(`Baseline written: ${known} known finding(s).`);
    return;
  }
  if (stale.length)
    console.log(`Gone since the baseline, run with --update to lock it in:\n${stale.join("\n")}`);
  console.log(`Audited polling check passes: ${known} known finding(s) in the baseline.`);
};

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) run();
