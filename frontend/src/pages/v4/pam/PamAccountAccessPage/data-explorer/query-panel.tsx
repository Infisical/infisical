import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import {
  CodeEditor,
  type CodeEditorDialect,
  type CodeEditorHandle
} from "@infisical/cipher/ui/code-editor";
import { DataTable, type DataTableColumn } from "@infisical/cipher/ui/data-table";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Kbd } from "@infisical/cipher/ui/kbd";
import { ResizablePanels } from "@infisical/cipher/ui/resizable-panels";
import { Spinner } from "@infisical/cipher/ui/spinner";
import { PlayIcon, SparklesIcon } from "lucide-react";

import { errorMessage, failed, toast } from "../../../access/toast";
import { AiPromptPopover, AiSetupPopover, type PromptAnchor } from "./ai-assist";
import { ExportMenu } from "./export-menu";
import {
  aiEditorPayload,
  AI_ERROR_MAX_LENGTH,
  type GenerateSqlRequest,
  type QueryResult,
  SqlGenerationMode
} from "./protocol";
import type { QueryTab } from "./use-tabs";

import styles from "./data-explorer.module.css";

const MAX_SQL_LENGTH = 50 * 1024;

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
  const verb: Record<string, string> = {
    INSERT: "inserted",
    UPDATE: "updated",
    DELETE: "deleted"
  };
  if (statusMessage[upper]) return statusMessage[upper];
  if (verb[upper] && fields.length === 0) {
    const count = rowCount ?? 0;
    return `${count} ${count === 1 ? "row" : "rows"} ${verb[upper]}`;
  }
  return "No rows returned";
};

const ResultsTable = ({ result }: { result: QueryResult }) => {
  const rows: ResultRow[] = result.rows.map((values, index) => ({
    index,
    values
  }));
  const columns: DataTableColumn<ResultRow>[] = result.fields.map(({ name }) => ({
    id: name,
    header: name,
    mono: true,
    minWidth: Math.max(140, Math.min(320, name.length * 10 + 80)),
    text: (row) => cellText(row.values[name]),
    render: (row) =>
      row.values[name] === null || row.values[name] === undefined ? (
        <span className={styles.muted}>NULL</span>
      ) : (
        cellText(row.values[name])
      )
  }));
  return (
    <DataTable
      label="Query results"
      rows={rows}
      columns={columns}
      getRowId={(row) => String(row.index)}
      rowLabel={(row) => `Row ${row.index + 1}`}
      variant="bordered"
      virtual
      height="fill"
      persistentStatus={
        result.isTruncated
          ? `Showing the first ${result.rows.length.toLocaleString()} rows. The result was truncated.`
          : undefined
      }
    />
  );
};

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

type EditorRange = { from: number; to: number; text: string; contents: string };
type Generation = { mode: SqlGenerationMode; cancel: () => void };
type FixReview = { original: string; explanation?: string };

const isCancelled = (cause: unknown) =>
  Boolean((cause as { cancelled?: boolean } | null)?.cancelled);

const padInsertion = (contents: string, from: number, to: number, text: string) => {
  if (from !== to) return text;
  const before = from > 0 && contents[from - 1] !== "\n" ? "\n" : "";
  const after = to < contents.length && contents[to] !== "\n" ? "\n" : "";
  return `${before}${text}${after}`;
};

const ServerMessages = ({ messages }: { messages: string[] }) =>
  messages.length === 0 ? null : (
    <div role="log" aria-label="Server messages" className={styles.serverMessages}>
      {messages.join("\n")}
    </div>
  );

export const QueryPanel = ({
  aiAssist,
  tab,
  dialect,
  executeQuery,
  cancelQuery,
  onSqlChange,
  onTransactionStateChange
}: {
  aiAssist?: AiQueryAssist;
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
  const [failedRun, setFailedRun] = useState<{ sql: string; range: EditorRange | null } | null>(
    null
  );
  const [messages, setMessages] = useState<string[]>([]);
  const [selected, setSelected] = useState("");
  const editorRef = useRef<CodeEditorHandle>(null);
  const sqlRef = useRef(tab.sql);
  const [prompt, setPrompt] = useState<{
    range: EditorRange;
    anchor: PromptAnchor;
  } | null>(null);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [generation, setGeneration] = useState<Generation | null>(null);
  const [isAiSetupOpen, setIsAiSetupOpen] = useState(false);
  const generationRef = useRef<Generation | null>(null);
  const [review, setReview] = useState<FixReview | null>(null);
  const reviewRef = useRef(review);

  useLayoutEffect(() => {
    sqlRef.current = tab.sql;
    reviewRef.current = review;
  });

  useEffect(() => () => generationRef.current?.cancel(), []);

  const captureRange = (wholeDocWhenEmpty: boolean): EditorRange | null => {
    const editor = editorRef.current;
    if (!editor) return null;
    const contents = sqlRef.current;
    const { from, to, text } = editor.getSelection();
    if (from === to && wholeDocWhenEmpty)
      return { from: 0, to: contents.length, text: contents, contents };
    return { from, to, text, contents };
  };

  const applySql = (range: EditorRange, sql: string) => {
    const editor = editorRef.current;
    if (!editor) return false;
    const contents = sqlRef.current;
    if (contents !== range.contents) {
      setPrompt(null);
      toast({
        title: "Nothing inserted",
        description: "The query changed while the AI was working. Try again."
      });
      return false;
    }
    const { from, to } = range;
    const applied = editor.replaceRange(from, to, padInsertion(contents, from, to, sql));
    if (!applied) failed("The generated SQL is too long for the editor");
    editor.focus();
    return applied;
  };

  const acceptFix = () => {
    setReview(null);
    editorRef.current?.focus();
  };

  const rejectFix = () => {
    const { current: pending } = reviewRef;
    if (!pending) return;
    setReview(null);
    editorRef.current?.replaceRange(0, sqlRef.current.length, pending.original);
    editorRef.current?.focus();
  };

  const changeSql = (sql: string) => {
    // Editing during review keeps the fix, the same as accepting it
    if (reviewRef.current) setReview(null);
    onSqlChange(sql);
  };

  const startGeneration = (
    request: Omit<GenerateSqlRequest, "schema" | "table">,
    range: EditorRange,
    onError: (message: string) => void,
    onDone: (generated: GeneratedSql, original: string) => void,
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
        const original = sqlRef.current;
        if (applySql(range, generated.sql)) onDone(generated, original);
      })
      .catch((cause: unknown) => {
        if (!isCancelled(cause))
          onError(errorMessage(cause) ?? "Couldn't generate SQL. Try again.");
      })
      .finally(() => {
        if (generationRef.current !== current) return;
        generationRef.current = null;
        setGeneration(null);
      });
  };

  const stopGeneration = () => generationRef.current?.cancel();

  const openPrompt = () => {
    if (!aiAssist || generationRef.current || reviewRef.current) return;
    if (!aiAssist.isAvailable) {
      setIsAiSetupOpen(true);
      return;
    }
    const range = captureRange(false);
    if (!range) return;
    const anchor = editorRef.current?.coordsAt(range.to);
    if (!anchor) return;
    setPromptError(null);
    setPrompt({ range, anchor });
  };

  const closePrompt = () => {
    setPrompt(null);
    setPromptError(null);
    editorRef.current?.focus();
  };

  const generate = (text: string) => {
    if (!prompt) return;
    setPromptError(null);
    startGeneration(
      {
        mode: SqlGenerationMode.Generate,
        prompt: text,
        ...aiEditorPayload(SqlGenerationMode.Generate, prompt.range.contents, prompt.range.text)
      },
      prompt.range,
      setPromptError,
      () => setPrompt(null)
    );
  };

  const fix = () => {
    if (!error || reviewRef.current || !failedRun || sqlRef.current !== failedRun.sql) return;
    const { range } = failedRun;
    if (!range?.text.trim()) return;
    setPrompt(null);
    startGeneration(
      {
        mode: SqlGenerationMode.Fix,
        prompt: "",
        ...aiEditorPayload(SqlGenerationMode.Fix, range.contents, range.text),
        error: { message: error.slice(0, AI_ERROR_MAX_LENGTH) }
      },
      range,
      (message) => failed("Couldn't fix the query", new Error(message)),
      ({ explanation }, original) => setReview({ original, explanation }),
      ({ explanation }) =>
        toast({
          title: "No changes suggested",
          description: explanation ?? "The AI didn't find anything to change in this query."
        })
    );
  };
  const run = async (sql: string) => {
    if (!sql.trim() || isRunning) return;
    const ranDocument = sqlRef.current;
    const ranRange = captureRange(true);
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
      setFailedRun({ sql: ranDocument, range: ranRange });
      setMessages((cause as { messages?: string[] } | null)?.messages ?? []);
      setResult(null);
    } finally {
      setIsRunning(false);
    }
  };

  const reviewReason = review ? "Accept or reject the suggested fix first" : undefined;
  const aiBusyReason = generation ? "Wait for the AI request to finish" : reviewReason;
  const fixDisabledReason =
    aiBusyReason ??
    (tab.sql === failedRun?.sql ? undefined : "Run the edited query to check it first");
  const runDisabledReason = reviewReason ?? (tab.sql.trim() ? undefined : "Write a query first");
  let editorShortcuts: Record<string, () => void> | undefined;
  if (review) editorShortcuts = { Escape: rejectFix };
  else if (aiAssist) editorShortcuts = { "Mod-i": openPrompt };

  const renderResults = () => {
    if (isRunning)
      return (
        <div
          style={{
            display: "flex",
            flex: 1,
            alignItems: "center",
            justifyContent: "center"
          }}
        >
          <Spinner size="base" label="Running query" />
        </div>
      );
    if (error)
      return (
        <div className={styles.padded}>
          <Alert
            tone="bad"
            title="Query failed"
            actions={
              aiAssist?.isAvailable &&
              (generation?.mode === SqlGenerationMode.Fix ? (
                <Button variant="outline" size="sm" icon="pause" onClick={stopGeneration}>
                  Stop fixing
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  icon={SparklesIcon}
                  disabledReason={fixDisabledReason}
                  onClick={fix}
                >
                  Fix with AI
                </Button>
              ))
            }
          >
            <span className={styles.mono}>{error}</span>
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
    <div className={styles.fillColumn}>
      <div role="toolbar" aria-label={`${tab.title} actions`} className={styles.toolbar}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "var(--cipher-space-8)"
          }}
        >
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
              disabledReason={runDisabledReason}
              onClick={() => run(selected || tab.sql)}
            >
              {selected ? "Run selection" : "Run"}
              <Kbd keys="mod+enter" size="sm" />
            </Button>
          )}
          {aiAssist &&
            (aiAssist.isAvailable ? (
              <Button
                variant="outline"
                size="sm"
                icon={SparklesIcon}
                disabledReason={aiBusyReason}
                onClick={openPrompt}
              >
                {selected ? "Edit SQL" : "Generate SQL"}
                <Kbd keys="mod+i" size="sm" />
              </Button>
            ) : (
              <AiSetupPopover
                hasNoAccess={aiAssist.hasNoAccess}
                open={isAiSetupOpen}
                onOpenChange={setIsAiSetupOpen}
              >
                <Button variant="outline" size="sm" icon={SparklesIcon}>
                  {selected ? "Edit SQL" : "Generate SQL"}
                  <Kbd keys="mod+i" size="sm" />
                </Button>
              </AiSetupPopover>
            ))}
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
      <ResizablePanels
        direction="vertical"
        className={styles.split}
        defaultSize={35}
        minSizes={[15, 20]}
        separatorLabel="Resize the query editor"
        start={
          <div className={styles.topPane}>
            <CodeEditor
              ref={editorRef}
              shortcuts={editorShortcuts}
              aria-label={`${tab.title} SQL`}
              value={tab.sql}
              onChange={changeSql}
              diffAgainst={review?.original}
              dialect={dialect}
              onRun={review ? acceptFix : run}
              onSelectionChange={setSelected}
              placeholder="Start writing SQL"
              maxLength={MAX_SQL_LENGTH}
              className="flex-1"
            />
            {prompt && (
              <AiPromptPopover
                anchor={prompt.anchor}
                hasSelection={Boolean(prompt.range.text)}
                isGenerating={generation?.mode === SqlGenerationMode.Generate}
                error={promptError}
                onGenerate={generate}
                onStop={stopGeneration}
                onClose={closePrompt}
              />
            )}
          </div>
        }
        end={
          <div className={styles.bottomPane}>
            {review && (
              <div className={styles.fixReview}>
                <Alert
                  tone="info"
                  title="Suggested Fix"
                  actions={
                    <>
                      <Button variant="outline" size="sm" onClick={rejectFix}>
                        Reject
                        <Kbd keys="esc" size="sm" />
                      </Button>
                      <Button size="sm" onClick={acceptFix}>
                        Accept
                        <Kbd keys="mod+enter" size="sm" />
                      </Button>
                    </>
                  }
                >
                  {review.explanation ??
                    "Review the changes in the editor before you run the query."}
                </Alert>
              </div>
            )}
            {renderResults()}
          </div>
        }
      />
      <ServerMessages messages={messages} />
      {!isRunning && result && !error && (
        <div className={styles.resultFooter}>
          <span className={styles.tabularNums}>
            {`${rowLabel(result)} in ${result.executionTimeMs} ms`}
          </span>
          {result.rows.length > 0 && <ExportMenu rows={result.rows} columns={fieldNames} />}
        </div>
      )}
    </div>
  );
};
