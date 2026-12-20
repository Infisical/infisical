import { useEffect, useMemo, useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import {
  Breadcrumb,
  type BreadcrumbCrumb,
  type BreadcrumbSwitcher
} from "@infisical/cipher/ui/breadcrumb";
import { Button } from "@infisical/cipher/ui/button";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DateRangePicker, type DateRangePreset } from "@infisical/cipher/ui/date-range-picker";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { NameLine } from "@infisical/cipher/ui/name-line";
import { Meta, Text } from "@infisical/cipher/ui/text";
import { endOfMinute, subHours, subMinutes } from "date-fns";

import type { TAgentVaultSessionLogRecord } from "@app/hooks/api/agentVault/types";

import { logColumns } from "../AgentVaultSessionsPage/session-logs-panel";
import type { TRun } from "./agent-connections";
import { demoRunRecords, type TDemoActivity } from "./demo-activity";

import liveCss from "../AgentVaultSessionsPage/session-logs-panel.module.css";
import css from "./agent-activity.module.css";

const MAX_DEPTH = 3;
// How many lines load at a time; older ones come with "Load older".
const SHOWN_LINES = 200;

// One token's part of an agent's activity. An MCP app has no tokens, so it is a single unnamed source.
export type TActivitySource = {
  key: string;
  name?: string;
  onBehalfOf?: string;
  runs: TRun[];
  // What its requests look like: proxied calls to its services, or tool calls through an MCP gateway.
  activity: TDemoActivity;
};

type TActivityLine = TAgentVaultSessionLogRecord & {
  lineKey: string;
  runPath: string[];
  source: TActivitySource;
};

type TSourceRun = { source: TActivitySource; run: TRun };

const ALL = "all";

const plural = (count: number, one: string) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? one : `${one}s`}`;

const startsWith = (path: string[], prefix: string[]) =>
  prefix.every((segment, index) => path[index] === segment);

// The segments one level below a scope, for that level's switcher.
const childSegments = (runs: TRun[], parent: string[]) =>
  [
    ...new Set(
      runs
        .filter((entry) => entry.path.length > parent.length && startsWith(entry.path, parent))
        .map((entry) => entry.path[parent.length])
    )
  ].sort((a, b) => a.localeCompare(b));

const levelSwitcher = (
  runs: TRun[],
  parent: string[],
  value: string | undefined,
  onPick: (path: string[]) => void
): BreadcrumbSwitcher => ({
  label: "Switch scope segment",
  searchable: true,
  placeholder: "Search this level",
  options: childSegments(runs, parent).map((segment) => ({ value: segment, label: segment })),
  value,
  onChange: (segment) => onPick([...parent, segment])
});

// The path as a breadcrumb, like the top bar's: a segment shows everything under it, and its switcher jumps to a
// sibling. The last crumb offers the next level down.
const PathTrail = ({
  runs,
  path,
  onChange
}: {
  runs: TRun[];
  path: string[];
  onChange: (path: string[]) => void;
}) => {
  const hasChildren = path.length < MAX_DEPTH && childSegments(runs, path).length > 0;
  const items: BreadcrumbCrumb[] = [
    { label: "All scopes", mono: true, onNavigate: () => onChange([]) },
    ...path.map((segment, index) => ({
      label: segment,
      mono: true,
      onNavigate: () => onChange(path.slice(0, index + 1)),
      switcher: levelSwitcher(runs, path.slice(0, index), segment, onChange)
    })),
    ...(hasChildren
      ? [{ label: "Choose…", mono: true, switcher: levelSwitcher(runs, path, undefined, onChange) }]
      : [])
  ];
  return (
    <div
      className={`flex h-10 items-center border border-[color:var(--cipher-line-soft)] px-2 ${css.trail}`}
    >
      <Breadcrumb items={items} lastIsCurrent={!hasChildren} />
    </div>
  );
};

const useActivityLines = (runs: TSourceRun[]) => {
  const [now] = useState(() => Date.now());
  return useMemo(
    () =>
      runs
        .flatMap(({ source, run }): TActivityLine[] =>
          demoRunRecords(source.activity, run, now).map((record) => ({
            ...record,
            lineKey: `${run.id}:${record.seq}`,
            runPath: run.path,
            source
          }))
        )
        .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts)),
    [runs, now]
  );
};

// Below a chosen prefix, a line shows only the rest of its scope; the breadcrumb already names the prefix. Each
// segment narrows to itself, like the breadcrumb does.
// Cipher's link button won't truncate with CSS, so the last segment is cut to what fits the column: 200px less
// padding holds about 22 characters of the mono face, counting " / " between segments. The title has the full scope.
const SCOPE_CHARS = 22;

const fitSegments = (segments: string[]) => {
  const total =
    segments.reduce((sum, segment) => sum + segment.length, 0) + 3 * (segments.length - 1);
  if (total <= SCOPE_CHARS) return segments;
  const last = segments[segments.length - 1];
  const room = Math.max(6, last.length - (total - SCOPE_CHARS) - 1);
  return [...segments.slice(0, -1), `${last.slice(0, room)}…`];
};

const pathColumn = (
  prefix: string[],
  onNarrow: (path: string[]) => void
): DataTableColumn<TActivityLine> => ({
  id: "path",
  header: "Scope",
  width: 200,
  text: (line) => line.runPath.slice(prefix.length).join(" / ") || "No scope",
  render: (line) => {
    const rest = line.runPath.slice(prefix.length);
    if (!rest.length) return line.runPath.length ? null : <Text muted>No scope</Text>;
    return (
      <Inline gap={0} align="center" wrap={false} style={{ minWidth: 0 }}>
        {fitSegments(rest).map((label, index) => {
          const target = [...prefix, ...rest.slice(0, index + 1)];
          return (
            <Inline
              key={target.join("/")}
              gap={0}
              align="center"
              wrap={false}
              style={{ flex: "none" }}
            >
              {index > 0 && (
                <Meta mono style={{ marginInline: 6 }}>
                  /
                </Meta>
              )}
              <Button
                variant="link"
                underline="hover"
                title={`Show only ${target.join(" / ")}`}
                onClick={() => onNarrow(target)}
              >
                <Meta mono>{label}</Meta>
              </Button>
            </Inline>
          );
        })}
      </Inline>
    );
  }
});

// Which token made the request, and for whom when it acted for a person. The name narrows the panel to that token.
const tokenColumn = (
  onPick?: (key: string) => void,
  onPickPerson?: (name: string) => void
): DataTableColumn<TActivityLine> => ({
  id: "token",
  header: "Token",
  // Wide enough for the person's name in the badge, which is what tells one message's token from the next.
  width: 270,
  text: (line) => line.source.name ?? "",
  render: (line) => (
    <NameLine
      media={<Icon name="key" size={16} label="Access token" />}
      badges={
        line.source.onBehalfOf ? (
          <Badge tone="soft" size="sm" collapse asChild>
            <button
              type="button"
              className="cursor-pointer"
              title={`Show only what it did on behalf of ${line.source.onBehalfOf}`}
              onClick={() => onPickPerson?.(line.source.onBehalfOf as string)}
            >
              {`On behalf of ${line.source.onBehalfOf}`}
            </button>
          </Badge>
        ) : undefined
      }
    >
      {onPick ? (
        <Button
          variant="link"
          underline="hover"
          title={`Show only ${line.source.name}`}
          onClick={() => onPick(line.source.key)}
        >
          {line.source.name}
        </Button>
      ) : (
        line.source.name
      )}
    </NameLine>
  )
});

const livePresets = (): DateRangePreset[] => {
  const now = new Date();
  return [
    { label: "Last 15 minutes", range: { from: subMinutes(now, 15), to: now } },
    { label: "Last hour", range: { from: subHours(now, 1), to: now } },
    { label: "Last 24 hours", range: { from: subHours(now, 24), to: now } }
  ];
};

// Prototype: while an agent is running, a new request arrives every few seconds, copied from its earlier ones.
const LIVE_EVERY_MS = 5000;

const useLiveArrivals = (lines: TActivityLine[], runs: TSourceRun[], isLive: boolean) => {
  const [arrivals, setArrivals] = useState<TActivityLine[]>([]);
  useEffect(() => {
    const running = runs.filter((entry) => !entry.run.endedAt);
    if (!isLive || !running.length || !lines.length) return undefined;
    const timer = setInterval(() => {
      setArrivals((previous) => {
        const target = running[previous.length % running.length];
        // A new line repeats one of the same token's earlier requests, so it never borrows another token's services.
        const own = lines.filter((line) => line.source === target.source);
        const template = (own.length ? own : lines)[previous.length % (own.length || lines.length)];
        return [
          {
            ...template,
            ts: new Date().toISOString(),
            lineKey: `live-${previous.length}`,
            runPath: target.run.path,
            source: target.source
          },
          ...previous
        ];
      });
    }, LIVE_EVERY_MS);
    return () => clearInterval(timer);
  }, [isLive, lines, runs]);
  return arrivals;
};

export const AgentActivity = ({
  sources,
  isActive,
  narrowed,
  onPickToken
}: {
  sources: TActivitySource[];
  // An agent with nothing live can't make new requests, so it is never live.
  isActive: boolean;
  // Set while the panel shows one token of an agent that has several.
  narrowed?: { label: string; onClear: () => void };
  onPickToken?: (key: string) => void;
}) => {
  const [person, setPerson] = useState(ALL);
  const allRuns = useMemo(
    () =>
      sources
        .filter((source) => person === ALL || source.onBehalfOf === person)
        .flatMap((source) => source.runs.map((entry): TSourceRun => ({ source, run: entry }))),
    [sources, person]
  );
  const runs = useMemo(() => allRuns.map((entry) => entry.run), [allRuns]);
  // An agent with one scope opens on it, so its lines don't all repeat it.
  const [path, setPath] = useState<string[]>(() => {
    const scopes = new Set(runs.map((entry) => entry.path.join("/")));
    return scopes.size === 1 ? runs[0].path : [];
  });
  // Narrowing to a person changes which scopes exist, so the scope starts over.
  const pickPerson = (name: string) => {
    setPerson(name);
    setPath([]);
  };
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(SHOWN_LINES);
  const under = useMemo(
    () => allRuns.filter((entry) => startsWith(entry.run.path, path)),
    [allRuns, path]
  );
  const lines = useActivityLines(under);
  const [range, setRange] = useState<{ from: Date; to: Date } | null>(null);
  const isRunning = under.some((entry) => !entry.run.endedAt);
  const arrivals = useLiveArrivals(lines, under, isRunning && !range);
  const term = search.trim().toLowerCase();
  const matching = [
    // Arrivals outlive a change of filter, so they are narrowed the same way the stored lines are.
    ...arrivals.filter(
      (line) =>
        startsWith(line.runPath, path) && (person === ALL || line.source.onBehalfOf === person)
    ),
    ...lines
  ]
    .filter(
      (line) =>
        !range ||
        (Date.parse(line.ts) >= range.from.getTime() && Date.parse(line.ts) <= range.to.getTime())
    )
    .filter((line) => !term || `${line.host}${line.path}`.toLowerCase().includes(term));
  const visible = matching.slice(0, shown);
  const hasPaths = runs.some((entry) => entry.path.length);
  const requests = under.reduce((sum, entry) => sum + entry.run.requests, 0);
  const isLive = isActive && !range;
  let emptyTitle = "No requests recorded";
  let emptyDescription: string | undefined;
  if (range) emptyTitle = "No requests in this range";
  else if (term) emptyTitle = "No requests match this search";
  else if (isLive) {
    emptyTitle = "Waiting for requests";
    emptyDescription = "Requests made through a proxy show up here within about a minute.";
  }
  // A column of one repeated value says nothing the breadcrumb or the panel's title doesn't.
  const hasManyScopes =
    new Set(visible.map((line) => line.runPath.slice(path.length).join("/"))).size > 1;
  const hasManyTokens = sources.length > 1;
  return (
    <Stack gap={12}>
      {hasPaths && <PathTrail runs={runs} path={path} onChange={setPath} />}
      <Inline gap={12} align="center" justify="between" wrap>
        <Inline gap={8} align="center" wrap={false}>
          {isLive ? (
            <>
              <Badge tone="ok" dot className={liveCss.liveBadge}>
                Live
              </Badge>
              <Meta>New requests show up here within about a minute.</Meta>
            </>
          ) : (
            <Meta>{plural(requests, "request")}</Meta>
          )}
        </Inline>
        <Inline gap={8} align="center">
          {narrowed && (
            <Button
              variant="outline"
              icon="key"
              iconRight="x"
              title="Show every token"
              onClick={narrowed.onClear}
            >
              {narrowed.label}
            </Button>
          )}
          {person !== ALL && (
            <Button
              variant="outline"
              icon="user"
              iconRight="x"
              title="Show everyone"
              onClick={() => pickPerson(ALL)}
            >
              {`On behalf of ${person}`}
            </Button>
          )}
          <Input
            icon="search"
            aria-label="Search requests"
            placeholder="Search hosts and paths..."
            width="md"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <DateRangePicker
            aria-label="Time range"
            placeholder="All time"
            align="end"
            withTime
            value={range ?? undefined}
            presets={isActive ? livePresets() : undefined}
            disabled={[{ after: new Date() }]}
            onValueChange={(next) =>
              setRange(next?.from && next.to ? { from: next.from, to: endOfMinute(next.to) } : null)
            }
          />
        </Inline>
      </Inline>
      <DataTable
        label="Requests"
        ghost={false}
        rows={visible}
        getRowId={(line) => line.lineKey}
        rowLabel={(line) => `${line.method} ${line.host}${line.path}`}
        columns={[
          ...(hasManyScopes ? [pathColumn(path, setPath)] : []),
          ...(hasManyTokens ? [tokenColumn(onPickToken, pickPerson)] : []),
          ...logColumns()
        ]}
        empty={
          <EmptyState
            size="sm"
            media="bare"
            icon="history"
            title={emptyTitle}
            description={emptyDescription}
          />
        }
      />
      {matching.length > visible.length && (
        <Inline justify="center">
          <Button variant="outline" size="sm" onClick={() => setShown(shown + SHOWN_LINES)}>
            Load older
          </Button>
        </Inline>
      )}
    </Stack>
  );
};
