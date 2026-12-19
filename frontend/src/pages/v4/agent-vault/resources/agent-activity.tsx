import { useEffect, useMemo, useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import {
  Breadcrumb,
  type BreadcrumbCrumb,
  type BreadcrumbSwitcher
} from "@infisical/cipher/ui/breadcrumb";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { DateRangePicker, type DateRangePreset } from "@infisical/cipher/ui/date-range-picker";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Snippet } from "@infisical/cipher/ui/snippet";
import { Meta, Text } from "@infisical/cipher/ui/text";
import { endOfMinute, subHours, subMinutes } from "date-fns";

import type { TAgentVaultSessionLogRecord } from "@app/hooks/api/agentVault/types";
import {
  sessionLogRecordKey,
  useAgentVaultSessionLogTimeline
} from "@app/hooks/api/agentVault/useAgentVaultSessionLogTimeline";

import { useV4Adapter } from "../../data/adapters";
import { logColumns } from "../AgentVaultSessionsPage/session-logs-panel";
import type { TRun } from "./agent-connections";

import liveCss from "../AgentVaultSessionsPage/session-logs-panel.module.css";

const MAX_DEPTH = 3;
// Prototype: how many lines one view shows; the real one pages through them.
const SHOWN_LINES = 200;

type TActivityLine = TAgentVaultSessionLogRecord & { lineKey: string; runPath: string[] };

const plural = (count: number, one: string) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? one : `${one}s`}`;

const startsWith = (path: string[], prefix: string[]) =>
  prefix.every((segment, index) => path[index] === segment);

// The segments one level below a path, for that level's switcher.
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
  label: "Switch path segment",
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
    { label: "All activity", media: <Icon name="activity" />, onNavigate: () => onChange([]) },
    ...path.map((segment, index) => ({
      label: segment,
      mono: true,
      onNavigate: () => onChange(path.slice(0, index + 1)),
      switcher: levelSwitcher(runs, path.slice(0, index), segment, onChange)
    })),
    ...(hasChildren
      ? [{ label: <Meta>Choose…</Meta>, switcher: levelSwitcher(runs, path, undefined, onChange) }]
      : [])
  ];
  return (
    <div className="border border-[color:var(--cipher-line-soft)] px-2 py-1">
      <Breadcrumb items={items} lastIsCurrent={!hasChildren} />
    </div>
  );
};

// Prototype: the demo has logs for only a few sessions, so each run borrows one and moves it to the run's start.
const DEMO_LOG_SOURCES = [1, 2, 5].map(
  (index) => `d1000000-0000-4000-8000-${String(index).padStart(12, "0")}`
);

const useDemoSource = (orgId: string, projectId: string, sessionId: string, now: number) => {
  const { history } = useV4Adapter("agentVault").useSessionLogs(orgId, projectId, sessionId, {
    isLive: false
  });
  return useAgentVaultSessionLogTimeline(history.data?.pages, now).records;
};

const useActivityLines = (orgId: string, projectId: string, runs: TRun[]) => {
  const [now] = useState(() => Date.now());
  const first = useDemoSource(orgId, projectId, DEMO_LOG_SOURCES[0], now);
  const second = useDemoSource(orgId, projectId, DEMO_LOG_SOURCES[1], now);
  const third = useDemoSource(orgId, projectId, DEMO_LOG_SOURCES[2], now);
  return useMemo(() => {
    const sources = [first, second, third];
    return runs
      .flatMap((entry): TActivityLine[] => {
        const source =
          sources[
            [...entry.id].reduce((sum, char) => sum + char.charCodeAt(0), 0) % sources.length
          ];
        const records = source.slice(0, Math.max(3, Math.round(entry.requests / 4)));
        if (!records.length) return [];
        const times = records.map((record) => Date.parse(record.ts));
        const start = Math.min(...times);
        const span = Math.max(Math.max(...times) - start, 1);
        const runStart = Date.parse(entry.startedAt);
        const runSpan = (entry.endedAt ? Date.parse(entry.endedAt) : now) - runStart;
        // Squeeze the borrowed lines into the run's own start and end.
        const at = (ts: string) => runStart + ((Date.parse(ts) - start) / span) * runSpan;
        return records.map((record) => ({
          ...record,
          ts: new Date(at(record.ts)).toISOString(),
          lineKey: `${entry.id}:${sessionLogRecordKey(record)}`,
          runPath: entry.path
        }));
      })
      .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  }, [first, second, third, runs, now]);
};

// Below a chosen prefix, a line shows only the rest of its path; the breadcrumb already names the prefix.
const pathColumn = (prefix: string[]): DataTableColumn<TActivityLine> => {
  const rest = (line: TActivityLine) => line.runPath.slice(prefix.length).join(" / ");
  return {
    id: "path",
    header: "Path",
    width: 280,
    text: (line) => rest(line) || "No path",
    render: (line) => {
      if (rest(line))
        return (
          <Meta mono truncate>
            {rest(line)}
          </Meta>
        );
      return line.runPath.length ? null : <Text muted>No path</Text>;
    }
  };
};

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

const useLiveArrivals = (lines: TActivityLine[], runs: TRun[], isLive: boolean) => {
  const [arrivals, setArrivals] = useState<TActivityLine[]>([]);
  useEffect(() => {
    const running = runs.filter((entry) => !entry.endedAt);
    if (!isLive || !running.length || !lines.length) return undefined;
    const timer = setInterval(() => {
      setArrivals((previous) => {
        const template = lines[previous.length % lines.length];
        const target = running[previous.length % running.length];
        return [
          {
            ...template,
            ts: new Date().toISOString(),
            lineKey: `live-${previous.length}`,
            runPath: target.path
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
  orgId,
  projectId,
  runs,
  byDay = false
}: {
  orgId: string;
  projectId: string;
  runs: TRun[];
  // MCP apps don't say which chat a call came from, so their activity is one stream with no paths.
  byDay?: boolean;
}) => {
  const [path, setPath] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const under = useMemo(() => runs.filter((entry) => startsWith(entry.path, path)), [runs, path]);
  const lines = useActivityLines(orgId, projectId, under);
  const [range, setRange] = useState<{ from: Date; to: Date } | null>(null);
  const isRunning = under.some((entry) => !entry.endedAt);
  const arrivals = useLiveArrivals(lines, under, isRunning && !range);
  if (!runs.length)
    return (
      <EmptyState
        size="sm"
        media="bare"
        icon="activity"
        title="No activity yet"
        description={
          byDay
            ? "Every call this app makes shows up here."
            : "Every request the agent makes shows up here. Add --path to group its work."
        }
        actions={
          byDay ? undefined : (
            <Snippet
              prompt="$"
              label="Run agent"
              value="infisical agent-vault run --path slack/C07QK2M4ZP/1797652134.004100 -- claude"
            />
          )
        }
      />
    );
  const term = search.trim().toLowerCase();
  const visible = [...arrivals.filter((line) => startsWith(line.runPath, path)), ...lines]
    .filter(
      (line) =>
        !range ||
        (Date.parse(line.ts) >= range.from.getTime() && Date.parse(line.ts) <= range.to.getTime())
    )
    .filter((line) => !term || `${line.host}${line.path}`.toLowerCase().includes(term))
    .slice(0, SHOWN_LINES);
  const hasPaths = runs.some((entry) => entry.path.length);
  const requests = under.reduce((sum, entry) => sum + entry.requests, 0);
  const isLive = isRunning && !range;
  return (
    <Stack gap={12}>
      {byDay && (
        <Text muted>
          This app doesn&apos;t tell Infisical which chat a call came from, so this is every chat
          together.
        </Text>
      )}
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
            presets={isRunning ? livePresets() : undefined}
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
        columns={
          // Once every line sits exactly at the chosen path, the breadcrumb already says it all.
          visible.some((line) => line.runPath.length !== path.length)
            ? [pathColumn(path), ...logColumns()]
            : logColumns()
        }
        empty={<Text muted>No requests match this search.</Text>}
      />
    </Stack>
  );
};
