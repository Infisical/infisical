import path from "node:path";
import { API } from "typescript/unstable/sync";

import type { Parts } from "./check-audited-polling-eval";
import { collectPolledReads, type PolledRead } from "./check-audited-polling-queries";
import { collectReadRoutes, type ReadMethod, type ReadRoute } from "./check-audited-polling-routes";

const EXCEPTION_MARKER = "audited-polling-ignore";
const EXCEPTION =
  /audited-polling-ignore\s+--\s+(\S.*?)\s*\(expires (\d{4}-\d{2}-\d{2}), approved by ([^)]*\S[^)]*)\)/;
export const EXCEPTION_FORMAT = `// ${EXCEPTION_MARKER} -- <reason> (expires YYYY-MM-DD, approved by <name>)`;

/** Routes that record an event in three different ways. Losing one means the check went blind. */
export const ALWAYS_AUDITED = [
  "/api/v1/app-connections",
  "/api/v1/cert-manager/signers",
  "/api/v4/secrets"
];

export type Finding = {
  kind: "audited" | "unresolved" | "backend";
  /** From the repository root. */
  file: string;
  line: number;
  message: string;
  /** Baseline entries: where the case is, then the case itself with one entry per audit event. */
  entries: readonly string[];
};

export type Report = {
  /** Findings that are not in the baseline or under an exception. */
  added: Finding[];
  /** Known cases whose file or name changed. */
  moved: string[];
  /** Baseline entries and exceptions that no longer match anything. */
  gone: string[];
  /** Exceptions without a reason, a date or an approver. */
  broken: string[];
  expired: string[];
  current: string[];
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

/** The URL as the backend registers it. Parameters lose their names, so renaming one keeps a case known. */
const describe = (matches: readonly ReadRoute[], url: readonly UrlSegment[]) => {
  const segments = matches[0]?.segments.map((segment, index) => {
    if (segment.startsWith(":")) return ":id";
    return url[index] && !("text" in url[index]) ? "*" : segment;
  });
  return `/${(segments ?? url.map((part) => ("text" in part ? part.text : ":id"))).join("/")}`;
};

const toFinding = (
  { mode, file, query, line, request }: PolledRead,
  routes: readonly ReadRoute[]
): Finding | undefined => {
  const at = `${file}#${query}`;
  const unresolved = (reason: string, detail = ""): Finding => ({
    kind: "unresolved",
    file,
    line,
    message: `${query} can repeat a read, but this check cannot tell whether it is audited: ${reason}${detail}.`,
    entries: [`${at}: ${reason}`]
  });
  if ("unresolved" in request) return unresolved(request.unresolved);
  const [start] = request.url;
  if (typeof start === "string" && /^https?:\/\//.test(start)) return undefined;
  const url = toSegments(request.url);
  const matches = routesFor(routes, request.method, url);
  const endpoint = `${request.method} ${describe(matches, url)}`;
  if (!matches.length) return unresolved(`no backend route was found for ${endpoint}`);
  const results = matches.map((route) => ({ route, events: route.auditEvents() }));
  const events = [...new Set(results.flatMap((result) => result.events ?? []))].sort();
  if (events.length) {
    const { source } = results.find((result) => result.events?.length)!.route;
    return {
      kind: "audited",
      file,
      line,
      message: `${query} ${mode === "timer" ? "repeats on a timer" : "polls"} ${endpoint}, which records ${events.join(", ")} on every read (backend/${source}).`,
      entries: events.map((event) => `${at}: ${mode} ${endpoint} (${event})`)
    };
  }
  const unread = results.find((result) => !result.events);
  return unread
    ? unresolved(
        `the code behind ${endpoint} could not be followed`,
        ` (backend/${unread.route.source})`
      )
    : undefined;
};

const caseOf = (entry: string) => entry.slice(entry.indexOf(": ") + 2);

/** Splits the differences from the baseline into new cases, moved ones and ones that are gone. */
const compare = (current: readonly string[], baseline: readonly string[]) => {
  const gone = baseline.filter((entry) => !current.includes(entry));
  const moved: string[] = [];
  const added = current
    .filter((entry) => !baseline.includes(entry))
    .filter((entry) => {
      const from = gone.findIndex((candidate) => caseOf(candidate) === caseOf(entry));
      if (from < 0) return true;
      moved.push(`${gone.splice(from, 1)[0]} -> ${entry.split(": ")[0]}`);
      return false;
    });
  return { added, moved, gone };
};

type Exception = { file: string; from: number; to: number; expires?: string };

/** Exceptions in a file, each covering its comment and the line after it. */
const exceptionsIn = (file: string, text: string): Exception[] => {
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
    const expires = comment.match(EXCEPTION)?.[2];
    const isDate = expires && !Number.isNaN(Date.parse(expires));
    return [{ file, from: index + 1, to: to + 1, expires: isDate ? expires : undefined }];
  });
};

export const checkAuditedPolling = ({
  repoRoot,
  baseline,
  readText
}: {
  repoRoot: string;
  baseline: readonly string[];
  readText: (file: string) => string;
}): Report => {
  const configs = ["frontend/tsconfig.app.json", "backend/tsconfig.json"].map((config) =>
    path.join(repoRoot, config)
  );
  const api = new API({ cwd: path.join(repoRoot, "frontend") });
  const frontendTexts = new Map<string, string>();
  let findings: Finding[];
  try {
    const snapshot = api.updateSnapshot({ openProjects: configs });
    const [frontend, backend] = configs.map((config) => {
      const project = snapshot.getProject(config);
      if (!project) throw new Error(`TypeScript could not open ${config}.`);
      return project;
    });
    const { routes, unreadLoops } = collectReadRoutes(
      backend,
      path.join(repoRoot, "backend"),
      readText
    );
    const lost = ALWAYS_AUDITED.filter(
      (known) =>
        !routes.some(
          (route) => `/${route.segments.join("/")}` === known && route.auditEvents()?.length
        )
    );
    if (lost.length)
      throw new Error(
        `No audit event was found on ${lost.join(", ")}, which should always have one, so this check can no longer see audit events. If the route was removed or is no longer audited, replace it in ALWAYS_AUDITED in frontend/scripts/check-audited-polling-report.ts.`
      );
    const reads = collectPolledReads(frontend, repoRoot, (file) => {
      const text = readText(file);
      frontendTexts.set(path.relative(repoRoot, file), text);
      return text;
    });
    findings = [
      ...reads.flatMap((read) => toFinding(read, routes) ?? []),
      ...unreadLoops.map(({ file, line }): Finding => ({
        kind: "backend",
        file: `backend/${file}`,
        line,
        message:
          "registers routes in a loop over a list this check cannot read, so it cannot tell whether a page polls an audited one.",
        entries: [`backend/${file}: registers routes in a loop over an unreadable list`]
      }))
    ];
  } finally {
    api.close();
  }

  const texts = new Map([
    ...frontendTexts,
    ...findings.map(({ file }) => [file, readText(path.join(repoRoot, file))] as const)
  ]);
  const exceptions = [...texts].flatMap(([file, text]) => exceptionsIn(file, text));
  const used = new Set<Exception>();
  const open = findings.filter(({ file, line }) => {
    const covering = exceptions.filter(
      (exception) => exception.file === file && line >= exception.from && line <= exception.to
    );
    covering.forEach((exception) => used.add(exception));
    return !covering.length;
  });
  const current = [...new Set(open.flatMap(({ entries }) => entries))].sort();
  const { added, moved, gone } = compare(current, baseline);
  const today = new Date().toISOString().slice(0, 10);
  const at = ({ file, from }: Exception) => `${file}:${from}  this ${EXCEPTION_MARKER}`;
  return {
    added: open.filter(({ entries }) => entries.some((entry) => added.includes(entry))),
    moved,
    gone: [
      ...gone,
      ...exceptions.filter((one) => !used.has(one)).map((one) => `${at(one)} covers nothing`)
    ],
    broken: exceptions
      .filter(({ expires }) => !expires)
      .map((one) => `${at(one)} must read ${EXCEPTION_FORMAT}`),
    expired: exceptions
      .filter(({ expires }) => expires && expires < today)
      .map((one) => `${at(one)} expired on ${one.expires}`),
    current
  };
};
