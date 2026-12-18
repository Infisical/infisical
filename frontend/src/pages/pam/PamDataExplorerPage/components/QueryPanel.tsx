import { useEffect, useRef, useState } from "react";
import { GripHorizontalIcon, SparklesIcon, SquareIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@app/components/v3/generic/Alert";
import { Button } from "@app/components/v3/generic/Button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3/generic/Tooltip";
import { cn } from "@app/components/v3/utils";

import {
  aiEditorPayload,
  AI_ERROR_MAX_LENGTH,
  type FieldInfo,
  type GenerateSqlRequest,
  SqlGenerationMode
} from "../data-explorer-types";
import { copyData, exportData } from "../data-export";
import type { SqlDialect } from "../sql-generation";
import type { QueryTab } from "../use-query-tabs";
import { AI_PROMPT_BOX_HEIGHT, AiPromptBox } from "./AiPromptBox";
import { ExportDropdown } from "./ExportDropdown";
import { QueryResultsTable } from "./QueryResultsTable";
import { QueryToolbar } from "./QueryToolbar";
import { SqlEditor, type SqlEditorHandle, type SqlEditorRange } from "./SqlEditor";

function getRowLabel(rowCount: number, shownRows: number, isTruncated: boolean): string {
  if (isTruncated && shownRows === 0) return "Result too large";
  // The banner above the grid already says the result was truncated
  const count = isTruncated ? shownRows : rowCount;
  return `${count} row${count !== 1 ? "s" : ""}`;
}

type QueryResult = {
  rows: Record<string, unknown>[];
  fields: FieldInfo[];
  rowCount: number | null;
  isTruncated: boolean;
  transactionOpen: boolean;
  command: string;
  executionTimeMs: number;
  messages?: string[];
};

const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");

export type GeneratedSql = { sql: string; explanation?: string };

export type AiQueryAssist = {
  isAvailable: boolean;
  hasNoAccess?: boolean;
  generateSql: (request: GenerateSqlRequest) => {
    promise: Promise<GeneratedSql>;
    cancel: () => void;
  };
  schema?: string;
  table?: string;
};

type Generation = { mode: SqlGenerationMode; cancel: () => void };
type FixReview = { original: string; explanation?: string };

const isCancelled = (err: unknown) => Boolean((err as { cancelled?: boolean })?.cancelled);

type Props = {
  aiAssist?: AiQueryAssist;
  tab: QueryTab;
  executeQuery: (connectionId: string, sql: string) => Promise<QueryResult>;
  cancelQuery: (connectionId: string) => void;
  onSqlChange: (sql: string) => void;
  onTransactionStateChange: (open: boolean) => void;
  dialect: SqlDialect;
};

export function QueryPanel({
  aiAssist,
  tab,
  executeQuery,
  cancelQuery,
  onSqlChange,
  onTransactionStateChange,
  dialect
}: Props) {
  const [isRunning, setIsRunning] = useState(false);
  const [result, setResult] = useState<QueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failedRun, setFailedRun] = useState<{ sql: string; range: SqlEditorRange | null } | null>(
    null
  );
  const [errorMessages, setErrorMessages] = useState<string[]>([]);
  const messages = error ? errorMessages : (result?.messages ?? []);
  const [isDragging, setIsDragging] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const sqlToRunRef = useRef<string>(tab.sql);
  const editorRef = useRef<SqlEditorHandle>(null);
  const [prompt, setPrompt] = useState<{
    range: SqlEditorRange;
    position: { top: number; left: number };
  } | null>(null);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [generation, setGeneration] = useState<Generation | null>(null);
  const [isAiSetupOpen, setIsAiSetupOpen] = useState(false);
  const generationRef = useRef<Generation | null>(null);
  const [review, setReview] = useState<FixReview | null>(null);
  const reviewRef = useRef(review);
  reviewRef.current = review;

  useEffect(() => () => generationRef.current?.cancel(), []);

  const startGeneration = (
    request: Omit<GenerateSqlRequest, "schema" | "table">,
    range: SqlEditorRange,
    onError: (message: string) => void,
    onDone: (generated: GeneratedSql, original: string) => void,
    selectInserted = true,
    onUnchanged?: (generated: GeneratedSql) => void
  ) => {
    if (!aiAssist?.isAvailable || generationRef.current) return;
    const { promise, cancel } = aiAssist.generateSql({
      ...request,
      schema: aiAssist.schema,
      table: aiAssist.table
    });
    const current: Generation = { mode: request.mode, cancel };
    generationRef.current = current;
    setGeneration(current);
    promise
      .then((generated) => {
        if (onUnchanged && generated.sql.trim() === range.text.trim()) {
          onUnchanged(generated);
          return;
        }
        const original = editorRef.current?.getRange(true)?.doc;
        if (original !== range.doc) {
          setPrompt(null);
          createNotification({
            type: "info",
            text: "The query changed while the AI was working, so nothing was inserted. Try again."
          });
          return;
        }
        if (editorRef.current?.replaceRange(range, generated.sql, selectInserted))
          onDone(generated, original);
        else
          createNotification({
            type: "error",
            text: "The generated SQL is too long for the editor"
          });
      })
      .catch((err: unknown) => {
        if (!isCancelled(err)) onError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (generationRef.current === current) {
          generationRef.current = null;
          setGeneration(null);
        }
      });
  };

  const stopGeneration = () => generationRef.current?.cancel();

  const openPrompt = () => {
    if (!aiAssist || generationRef.current || reviewRef.current) return;
    if (!aiAssist.isAvailable) {
      setIsAiSetupOpen(true);
      return;
    }
    const range = editorRef.current?.getRange(false);
    if (!range) return;
    const position = editorRef.current?.getPromptPosition(range.to, AI_PROMPT_BOX_HEIGHT) ?? {
      top: 8,
      left: 8
    };
    setPromptError(null);
    setPrompt({ range, position });
  };

  const closePrompt = () => {
    setPrompt(null);
    setPromptError(null);
    editorRef.current?.focus();
  };

  const handleGenerate = (text: string) => {
    if (!prompt) return;
    setPromptError(null);
    startGeneration(
      {
        mode: SqlGenerationMode.Generate,
        prompt: text,
        ...aiEditorPayload(SqlGenerationMode.Generate, prompt.range.doc, prompt.range.text)
      },
      prompt.range,
      setPromptError,
      () => setPrompt(null)
    );
  };

  const acceptFix = () => {
    setReview(null);
    editorRef.current?.focus();
  };

  const rejectFix = () => {
    const { current: pending } = reviewRef;
    if (!pending) return;
    setReview(null);
    editorRef.current?.setDoc(pending.original);
  };

  const changeSql = (sql: string) => {
    // Editing during review keeps the fix, the same as accepting it
    if (reviewRef.current) setReview(null);
    onSqlChange(sql);
  };

  const handleFix = () => {
    if (!error || reviewRef.current || !failedRun || tab.sql !== failedRun.sql) return;
    const { range } = failedRun;
    if (!range || !range.text.trim()) return;
    setPrompt(null);
    startGeneration(
      {
        mode: SqlGenerationMode.Fix,
        prompt: "",
        ...aiEditorPayload(SqlGenerationMode.Fix, range.doc, range.text),
        error: { message: error.slice(0, AI_ERROR_MAX_LENGTH) }
      },
      range,
      (message) => createNotification({ type: "error", text: message }),
      ({ explanation }, original) => setReview({ original, explanation }),
      false,
      ({ explanation }) =>
        createNotification({
          type: "info",
          title: "No changes suggested",
          text: explanation ?? "The AI didn't find anything to change in this query."
        })
    );
  };

  const isFixStale = tab.sql !== failedRun?.sql;

  const containerRef = useRef<HTMLDivElement>(null);
  const editorPaneRef = useRef<HTMLDivElement>(null);
  const splitPctRef = useRef(40);

  useEffect(() => {
    if (editorPaneRef.current) {
      editorPaneRef.current.style.height = `${splitPctRef.current}%`;
    }
  }, []);

  const runSql = async (sqlToRun: string) => {
    const ranRange = editorRef.current?.getRange(true) ?? null;
    setIsRunning(true);
    setError(null);
    setErrorMessages([]);
    try {
      const res = await executeQuery(tab.connectionId, sqlToRun);
      onTransactionStateChange(res.transactionOpen);
      setResult(res);
    } catch (err) {
      // The server reports transactionOpen on errors; without it (WS drop, timeout) assume the transaction is gone
      onTransactionStateChange((err as { transactionOpen?: boolean })?.transactionOpen ?? false);
      setError(err instanceof Error ? err.message : String(err));
      setFailedRun({ sql: tab.sql, range: ranRange });
      setErrorMessages((err as { messages?: string[] })?.messages ?? []);
      setResult(null);
    } finally {
      setIsRunning(false);
    }
  };

  const handleRun = async (sqlToRun?: string) => {
    const query = sqlToRun ?? sqlToRunRef.current;
    if (!query.trim() || isRunning) return;
    await runSql(query);
  };

  const handleCommit = async () => {
    await runSql("COMMIT");
  };

  const handleRollback = async () => {
    await runSql("ROLLBACK");
  };

  useEffect(() => {
    if (!isDragging) return undefined;

    const onMouseMove = (e: MouseEvent) => {
      const container = containerRef.current;
      const editorPane = editorPaneRef.current;
      if (!container || !editorPane) return;
      const rect = container.getBoundingClientRect();
      const pct = Math.min(85, Math.max(10, ((e.clientY - rect.top) / rect.height) * 100));
      splitPctRef.current = pct;
      editorPane.style.height = `${pct}%`;
    };

    const onMouseUp = () => setIsDragging(false);

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [isDragging]);

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <QueryToolbar
        isRunning={isRunning}
        isInTransaction={tab.isInTransaction}
        hasSelection={hasSelection}
        onRun={handleRun}
        isRunDisabled={Boolean(review)}
        onCommit={handleCommit}
        onRollback={handleRollback}
        onCancel={() => cancelQuery(tab.connectionId)}
        onAskAi={aiAssist ? openPrompt : undefined}
        isAskAiDisabled={Boolean(generation) || Boolean(review)}
        isAiAvailable={aiAssist?.isAvailable}
        hasNoAiAccess={aiAssist?.hasNoAccess}
        isAiSetupOpen={isAiSetupOpen}
        onAiSetupOpenChange={setIsAiSetupOpen}
      />
      <div
        ref={containerRef}
        className={cn("flex flex-1 flex-col overflow-hidden", isDragging && "select-none")}
      >
        <div
          ref={editorPaneRef}
          className="relative min-h-0 overflow-hidden"
          style={{ backgroundColor: "var(--color-card)" }}
        >
          <SqlEditor
            editorRef={editorRef}
            onAskAi={aiAssist && !review ? openPrompt : undefined}
            onEscape={review ? rejectFix : undefined}
            diffAgainst={review?.original}
            value={tab.sql}
            onChange={changeSql}
            onExecute={(s) => (review ? acceptFix() : handleRun(s))}
            onSelectionChange={setHasSelection}
            onSqlToRunChange={(s) => {
              sqlToRunRef.current = s;
            }}
            sqlDialect={dialect}
          />
          {prompt && (
            <AiPromptBox
              position={prompt.position}
              hasSelection={Boolean(prompt.range.text)}
              isGenerating={generation?.mode === SqlGenerationMode.Generate}
              error={promptError}
              onGenerate={handleGenerate}
              onStop={stopGeneration}
              onClose={closePrompt}
            />
          )}
        </div>

        {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions */}
        <div
          className="group relative z-10 h-0 shrink-0 cursor-row-resize"
          onMouseDown={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
        >
          <div
            className={cn(
              "absolute inset-x-0 top-0 h-px bg-border transition-colors group-hover:bg-muted",
              isDragging && "bg-muted"
            )}
          />
          <div
            className={cn(
              "absolute top-0 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-sm bg-border px-2 text-muted transition-colors group-hover:bg-muted group-hover:text-foreground",
              isDragging && "bg-muted text-foreground"
            )}
          >
            <GripHorizontalIcon className="size-3" />
          </div>
        </div>

        <div className="relative z-0 flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
          {review && (
            <Alert variant="info" className="mx-3 mt-3 w-auto">
              <SparklesIcon />
              <AlertTitle>Suggested Fix</AlertTitle>
              <AlertDescription>
                <span>
                  {review.explanation ??
                    "Review the changes in the editor before you run the query."}
                </span>
                <AlertAction className="flex gap-2">
                  <Button size="xs" variant="outline" onClick={rejectFix} className="gap-1.5">
                    Reject
                    <span className="opacity-60">Esc</span>
                  </Button>
                  <Button size="xs" onClick={acceptFix} className="gap-1.5">
                    Accept
                    <span className="opacity-60">{isMac ? "⌘" : "Ctrl"} ↵</span>
                  </Button>
                </AlertAction>
              </AlertDescription>
            </Alert>
          )}
          <div className="min-h-0 flex-1 overflow-hidden">
            <QueryResultsTable
              result={result}
              error={error}
              isRunning={isRunning}
              errorAction={
                aiAssist?.isAvailable &&
                (generation?.mode === SqlGenerationMode.Fix ? (
                  <Button size="xs" variant="outline" onClick={stopGeneration} className="gap-1.5">
                    <SquareIcon className="size-3 text-danger" />
                    Stop Fixing
                  </Button>
                ) : (
                  <Tooltip open={isFixStale ? undefined : false}>
                    <TooltipTrigger asChild>
                      <span>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={handleFix}
                          isDisabled={Boolean(generation) || Boolean(review) || isFixStale}
                          className="gap-1.5"
                        >
                          <SparklesIcon className="size-3" />
                          Fix with AI
                        </Button>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>Run the edited query to check it first</TooltipContent>
                  </Tooltip>
                ))
              }
            />
          </div>
          {!isRunning && messages.length > 0 && (
            <div className="max-h-24 shrink-0 overflow-y-auto border-t border-border px-3 py-1.5 font-mono text-xs whitespace-pre-wrap text-muted">
              {messages.join("\n")}
            </div>
          )}
          {!isRunning && result && !error && (
            <div className="flex shrink-0 items-center justify-between border-t border-border px-3 py-1">
              <span className="text-xs text-muted">
                {[
                  result.rowCount != null
                    ? getRowLabel(result.rowCount, result.rows.length, result.isTruncated)
                    : result.command,
                  `${result.executionTimeMs}ms`
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              {result.rows.length > 0 && (
                <ExportDropdown
                  onExport={(fmt) =>
                    exportData(
                      result.rows,
                      result.fields.map((f) => f.name),
                      fmt
                    )
                  }
                  onCopy={(fmt) =>
                    copyData(
                      result.rows,
                      result.fields.map((f) => f.name),
                      fmt
                    )
                  }
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
