import { type ReactNode, useId, useRef, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { CodeEditor, type CodeEditorDialect } from "@infisical/cipher/ui/code-editor";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Kbd } from "@infisical/cipher/ui/kbd";
import { Spinner } from "@infisical/cipher/ui/spinner";
import { PlayIcon } from "lucide-react";

import { ExportMenu } from "./export-menu";
import type { QueryResult } from "./protocol";
import { useFillHeight } from "./use-fill-height";
import type { QueryTab } from "./use-tabs";

const MAX_SQL_LENGTH = 50 * 1024;
const DEFAULT_EDITOR_PERCENT = 35;
const MIN_EDITOR_PERCENT = 15;
const MAX_EDITOR_PERCENT = 80;
const KEYBOARD_STEP_PERCENT = 5;

const clampSplit = (percent: number) =>
  Math.min(MAX_EDITOR_PERCENT, Math.max(MIN_EDITOR_PERCENT, percent));

type ResultRow = { index: number; values: Record<string, unknown> };

const cellText = (value: unknown) => {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
};

const rowLabel = ({ rowCount, rows, isTruncated, command }: QueryResult) => {
  if (rowCount === null) return command;
  if (isTruncated && rows.length === 0) return "Result too large";
  const count = isTruncated ? rows.length : rowCount;
  return `${count.toLocaleString()} ${count === 1 ? "row" : "rows"}`;
};

const emptyResultMessage = ({ command, rowCount, fields }: QueryResult) => {
  const upper = command.toUpperCase();
  const statusMessage: Record<string, string> = {
    BEGIN: "Transaction started",
    COMMIT: "Transaction committed",
    ROLLBACK: "Transaction rolled back"
  };
  const verb: Record<string, string> = { INSERT: "inserted", UPDATE: "updated", DELETE: "deleted" };
  if (statusMessage[upper]) return statusMessage[upper];
  if (verb[upper] && fields.length === 0) {
    const count = rowCount ?? 0;
    return `${count} ${count === 1 ? "row" : "rows"} ${verb[upper]}`;
  }
  return "No rows returned";
};

const ResultsTable = ({ result }: { result: QueryResult }) => {
  const [containerRef, height] = useFillHeight<HTMLDivElement>();
  const rows: ResultRow[] = result.rows.map((values, index) => ({ index, values }));
  const columns: DataTableColumn<ResultRow>[] = result.fields.map(({ name }) => ({
    id: name,
    header: name,
    mono: true,
    minWidth: Math.max(140, Math.min(320, name.length * 10 + 80)),
    text: (row) => cellText(row.values[name]),
    render: (row) =>
      row.values[name] === null || row.values[name] === undefined ? (
        <span style={{ color: "var(--cipher-muted)" }}>NULL</span>
      ) : (
        cellText(row.values[name])
      )
  }));
  return (
    <div ref={containerRef} style={{ position: "relative", flex: 1, minHeight: 0, minWidth: 0 }}>
      {height !== undefined && (
        <div style={{ position: "absolute", inset: 0 }}>
          <DataTable
            label="Query results"
            rows={rows}
            columns={columns}
            getRowId={(row) => String(row.index)}
            rowLabel={(row) => `Row ${row.index + 1}`}
            variant="bordered"
            virtual
            height={height}
            persistentStatus={
              result.isTruncated
                ? `Showing the first ${result.rows.length.toLocaleString()} rows. The result was truncated.`
                : undefined
            }
          />
        </div>
      )}
    </div>
  );
};

const ServerMessages = ({ messages }: { messages: string[] }) =>
  messages.length === 0 ? null : (
    <div
      role="log"
      aria-label="Server messages"
      style={{
        maxHeight: 96,
        flexShrink: 0,
        overflowY: "auto",
        padding: "0 var(--cipher-space-12) var(--cipher-space-8)",
        color: "var(--cipher-muted)",
        fontFamily: "var(--cipher-type-mono-font-family)",
        whiteSpace: "pre-wrap",
        overflowWrap: "anywhere"
      }}
    >
      {messages.join("\n")}
    </div>
  );

const ResizableSplit = ({ top, bottom }: { top: ReactNode; bottom: ReactNode }) => {
  const [split, setSplit] = useState(DEFAULT_EDITOR_PERCENT);
  const [isResizing, setIsResizing] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const isActive = isResizing || isFocused;
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const topPaneId = useId();

  const splitFromPointer = (clientY: number) => {
    const container = splitContainerRef.current;
    if (!container) return;
    const bounds = container.getBoundingClientRect();
    if (bounds.height > 0) setSplit(clampSplit(((clientY - bounds.top) / bounds.height) * 100));
  };

  return (
    <div
      ref={splitContainerRef}
      style={{
        display: "flex",
        flex: 1,
        flexDirection: "column",
        minHeight: 0,
        userSelect: isResizing ? "none" : undefined
      }}
    >
      <div
        id={topPaneId}
        style={{
          height: `${split}%`,
          flexShrink: 0,
          minHeight: 0,
          padding: "0 var(--cipher-space-12) var(--cipher-space-8)"
        }}
      >
        {top}
      </div>
      <div
        role="separator"
        tabIndex={0}
        aria-label="Resize the query editor"
        aria-controls={topPaneId}
        aria-orientation="horizontal"
        aria-valuemin={MIN_EDITOR_PERCENT}
        aria-valuemax={MAX_EDITOR_PERCENT}
        aria-valuenow={Math.round(split)}
        aria-valuetext={`Editor takes ${Math.round(split)}% of the height`}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          setIsResizing(true);
        }}
        onPointerMove={(event) => {
          if (isResizing) splitFromPointer(event.clientY);
        }}
        onPointerUp={(event) => {
          event.currentTarget.releasePointerCapture(event.pointerId);
          setIsResizing(false);
        }}
        onPointerCancel={() => setIsResizing(false)}
        onFocus={() => setIsFocused(true)}
        onBlur={() => setIsFocused(false)}
        onDoubleClick={() => setSplit(DEFAULT_EDITOR_PERCENT)}
        onKeyDown={(event) => {
          const next = {
            ArrowUp: split - KEYBOARD_STEP_PERCENT,
            ArrowDown: split + KEYBOARD_STEP_PERCENT,
            Home: MIN_EDITOR_PERCENT,
            End: MAX_EDITOR_PERCENT
          }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          setSplit(clampSplit(next));
        }}
        style={{
          display: "flex",
          alignItems: "center",
          flexShrink: 0,
          height: "var(--cipher-space-8)",
          marginBlock: "calc(-1 * var(--cipher-space-4))",
          position: "relative",
          zIndex: 1,
          cursor: "row-resize",
          touchAction: "none",
          outline: "none"
        }}
      >
        <div
          style={{
            flex: 1,
            height: isActive ? 2 : "var(--cipher-size-control-border)",
            background: isActive ? "var(--cipher-accent-fg)" : "var(--cipher-line-soft)"
          }}
        />
      </div>
      <div
        style={{
          display: "flex",
          flex: 1,
          flexDirection: "column",
          minHeight: 0,
          padding: "var(--cipher-space-12)"
        }}
      >
        {bottom}
      </div>
    </div>
  );
};

export const QueryPanel = ({
  tab,
  dialect,
  executeQuery,
  cancelQuery,
  onSqlChange,
  onTransactionStateChange
}: {
  tab: QueryTab;
  dialect: CodeEditorDialect;
  executeQuery: (connectionId: string, sql: string) => Promise<QueryResult>;
  cancelQuery: (connectionId: string) => void;
  onSqlChange: (sql: string) => void;
  onTransactionStateChange: (open: boolean) => void;
}) => {
  const [isRunning, setIsRunning] = useState(false);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<string[]>([]);
  const [selected, setSelected] = useState("");
  const run = async (sql: string) => {
    if (!sql.trim() || isRunning) return;
    setIsRunning(true);
    setError(null);
    setMessages([]);
    try {
      const next = await executeQuery(tab.connectionId, sql);
      onTransactionStateChange(next.transactionOpen);
      setResult(next);
      setMessages(next.messages ?? []);
    } catch (cause) {
      // A rejection without a server reply (a dropped socket or a timeout) means the transaction is gone
      onTransactionStateChange(false);
      setError(cause instanceof Error ? cause.message : String(cause));
      setMessages((cause as { messages?: string[] } | null)?.messages ?? []);
      setResult(null);
    } finally {
      setIsRunning(false);
    }
  };

  const renderResults = () => {
    if (isRunning)
      return (
        <div style={{ display: "flex", flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Spinner size="base" label="Running query" />
        </div>
      );
    if (error)
      return (
        <div style={{ padding: "var(--cipher-space-12)" }}>
          <Alert tone="bad" title="Query failed">
            <span
              style={{
                fontFamily: "var(--cipher-type-mono-font-family)",
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere"
              }}
            >
              {error}
            </span>
          </Alert>
        </div>
      );
    if (!result)
      return <EmptyState icon={PlayIcon} title="Run a query to see results" media="bare" />;
    if (result.rows.length === 0)
      return (
        <EmptyState
          icon="check-c"
          media="bare"
          title={
            result.isTruncated
              ? "The first row is too large to display. Select fewer or smaller columns."
              : emptyResultMessage(result)
          }
        />
      );
    return <ResultsTable result={result} />;
  };

  const fieldNames = result?.fields.map(({ name }) => name) ?? [];

  return (
    <div style={{ display: "flex", flex: 1, flexDirection: "column", minHeight: 0, minWidth: 0 }}>
      <div
        role="toolbar"
        aria-label={`${tab.title} actions`}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "var(--cipher-space-8)",
          padding: "var(--cipher-space-8) var(--cipher-space-12)"
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "var(--cipher-space-8)" }}>
          {isRunning ? (
            <Button
              variant="outline"
              size="sm"
              icon="pause"
              onClick={() => cancelQuery(tab.connectionId)}
            >
              Cancel
            </Button>
          ) : (
            <Button
              size="sm"
              icon={PlayIcon}
              disabledReason={tab.sql.trim() ? undefined : "Write a query first"}
              onClick={() => run(selected || tab.sql)}
            >
              {selected ? "Run selection" : "Run"}
              <Kbd keys="mod+enter" size="sm" />
            </Button>
          )}
          {tab.isInTransaction && (
            <>
              <Button
                variant="outline"
                size="sm"
                icon="check"
                disabledReason={isRunning ? "A query is running" : undefined}
                onClick={() => run("COMMIT")}
              >
                Commit
              </Button>
              <Button
                variant="outline"
                size="sm"
                icon="undo"
                disabledReason={isRunning ? "A query is running" : undefined}
                onClick={() => run("ROLLBACK")}
              >
                Rollback
              </Button>
            </>
          )}
        </div>
        {tab.isInTransaction && <Badge tone="warn">Transaction open</Badge>}
      </div>
      <ResizableSplit
        top={
          <CodeEditor
            aria-label={`${tab.title} SQL`}
            value={tab.sql}
            onChange={onSqlChange}
            dialect={dialect}
            onRun={run}
            onSelectionChange={setSelected}
            placeholder="Start writing SQL"
            maxLength={MAX_SQL_LENGTH}
            style={{ height: "100%" }}
          />
        }
        bottom={renderResults()}
      />
      <ServerMessages messages={messages} />
      {!isRunning && result && !error && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "var(--cipher-space-8)",
            padding: "0 var(--cipher-space-12) var(--cipher-space-8)",
            color: "var(--cipher-muted)"
          }}
        >
          <span style={{ fontVariantNumeric: "tabular-nums" }}>
            {`${rowLabel(result)} in ${result.executionTimeMs} ms`}
          </span>
          {result.rows.length > 0 && <ExportMenu rows={result.rows} columns={fieldNames} />}
        </div>
      )}
    </div>
  );
};
