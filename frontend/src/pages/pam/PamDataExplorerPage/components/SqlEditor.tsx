import { type RefObject, useEffect, useImperativeHandle, useRef } from "react";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { MSSQL, MySQL, PostgreSQL, sql, type SQLDialect } from "@codemirror/lang-sql";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { unifiedMergeView } from "@codemirror/merge";
import { Compartment, EditorState, type Transaction } from "@codemirror/state";
import { EditorView, keymap, placeholder, type ViewUpdate } from "@codemirror/view";
import { tags } from "@lezer/highlight";

import type { SqlDialect } from "../sql-generation";

const infisicalTheme = EditorView.theme({
  "&": { height: "100%", fontSize: "13px", backgroundColor: "var(--color-card)" },
  "&.cm-editor": { backgroundColor: "var(--color-card)" },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "var(--font-mono)",
    backgroundColor: "var(--color-card)",
    scrollbarWidth: "thin",
    scrollbarColor: "var(--color-scrollbar-track-thumb) transparent"
  },
  ".cm-scroller::-webkit-scrollbar": { width: "4px", height: "4px" },
  ".cm-scroller::-webkit-scrollbar-track": { background: "transparent" },
  ".cm-scroller::-webkit-scrollbar-thumb": {
    background: "var(--color-scrollbar-track-thumb)",
    borderRadius: "2px"
  },
  ".cm-content": {
    padding: "8px 0",
    caretColor: "var(--color-project)",
    backgroundColor: "var(--color-card)"
  },
  ".cm-line": { backgroundColor: "transparent" },
  ".cm-gutters": {
    backgroundColor: "var(--color-card)",
    borderRight: "1px solid var(--color-border)",
    color: "var(--color-muted)"
  },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 12px 0 8px" },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in srgb, var(--color-border-control) 50%, transparent)"
  },
  ".cm-activeLineGutter": {
    backgroundColor: "color-mix(in srgb, var(--color-border-control) 50%, transparent)"
  },
  ".cm-cursor": { borderLeftColor: "var(--color-project)" },
  ".cm-selectionBackground": { backgroundColor: "var(--color-border-control) !important" },
  "&.cm-focused .cm-selectionBackground": {
    backgroundColor: "var(--color-border-control) !important"
  },
  ".cm-matchingBracket": {
    backgroundColor: "var(--color-surface-selected)",
    color: "var(--color-project) !important"
  },
  "&.cm-merge-b .cm-changedLine": {
    backgroundColor: "color-mix(in srgb, var(--color-success) 10%, transparent)"
  },
  "&.cm-merge-b .cm-changedText": {
    background: "color-mix(in srgb, var(--color-success) 28%, transparent)"
  },
  ".cm-deletedChunk": {
    backgroundColor: "color-mix(in srgb, var(--color-danger) 10%, transparent)"
  },
  ".cm-deletedChunk .cm-deletedText, &.cm-merge-b .cm-deletedText": {
    background: "color-mix(in srgb, var(--color-danger) 28%, transparent)"
  },
  ".cm-deletedLine del, .cm-insertedLine": { textDecoration: "none" }
});

const infisicalHighlight = HighlightStyle.define(
  [
    { tag: tags.keyword, color: "var(--color-info)", fontWeight: "600" },
    { tag: tags.string, color: "var(--color-success)" },
    { tag: tags.number, color: "var(--color-warning)" },
    { tag: tags.comment, color: "var(--color-muted)", fontStyle: "italic" },
    { tag: tags.operator, color: "var(--color-label)" },
    { tag: tags.punctuation, color: "var(--color-label)" },
    { tag: tags.separator, color: "var(--color-label)" },
    { tag: tags.bracket, color: "var(--color-label)" },
    { tag: tags.name, color: "var(--color-foreground)" },
    { tag: tags.function(tags.name), color: "var(--color-info)" },
    { tag: tags.typeName, color: "var(--color-warning)" },
    { tag: tags.bool, color: "var(--color-info)" },
    { tag: tags.null, color: "var(--color-muted)" },
    { tag: tags.special(tags.string), color: "var(--color-success)" },
    { tag: tags.invalid, color: "var(--color-danger)" }
  ],
  { all: { color: "var(--color-foreground)" } }
);

const EDITOR_DIALECTS: Partial<Record<SqlDialect, SQLDialect>> = {
  mysql: MySQL,
  mssql: MSSQL
};

const MAX_SQL_BYTES = 50 * 1024; // 50KB — matches backend Zod limit

const maxSqlLength = EditorState.transactionFilter.of((tr: Transaction) => {
  if (tr.docChanged && tr.newDoc.length > MAX_SQL_BYTES) return [];
  return tr;
});

export type SqlEditorRange = { from: number; to: number; doc: string; text: string };

export type SqlEditorHandle = {
  getRange: (wholeDocWhenEmpty: boolean) => SqlEditorRange | null;
  getPromptPosition: (pos: number, boxHeight: number) => { top: number; left: number } | null;
  replaceRange: (range: SqlEditorRange, sql: string, selectInserted?: boolean) => boolean;
  setDoc: (doc: string) => void;
  focus: () => void;
};

const padInsertion = (doc: string, from: number, to: number, text: string) => {
  if (from !== to) return text;
  const before = from > 0 && doc[from - 1] !== "\n" ? "\n" : "";
  const after = to < doc.length && doc[to] !== "\n" ? "\n" : "";
  return `${before}${text}${after}`;
};

const diffView = (original: string | undefined) =>
  original === undefined ? [] : unifiedMergeView({ original, mergeControls: false, gutter: false });

type Props = {
  editorRef?: RefObject<SqlEditorHandle | null>;
  onAskAi?: () => void;
  onEscape?: () => void;
  diffAgainst?: string;
  value: string;
  onChange: (value: string) => void;
  onExecute: (sql: string) => void;
  onSelectionChange: (hasSelection: boolean) => void;
  onSqlToRunChange: (sql: string) => void;
  sqlDialect: SqlDialect;
};

export function SqlEditor({
  editorRef,
  onAskAi,
  onEscape,
  diffAgainst,
  value,
  onChange,
  onExecute,
  onSelectionChange,
  onSqlToRunChange,
  sqlDialect
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onExecuteRef = useRef(onExecute);
  const onChangeRef = useRef(onChange);
  const onSelectionChangeRef = useRef(onSelectionChange);
  const onSqlToRunChangeRef = useRef(onSqlToRunChange);
  onExecuteRef.current = onExecute;
  onChangeRef.current = onChange;
  onSelectionChangeRef.current = onSelectionChange;
  onSqlToRunChangeRef.current = onSqlToRunChange;
  const onAskAiRef = useRef(onAskAi);
  onAskAiRef.current = onAskAi;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const diffCompartment = useRef(new Compartment());

  useImperativeHandle(
    editorRef,
    () => ({
      getRange: (wholeDocWhenEmpty) => {
        const view = viewRef.current;
        if (!view) return null;
        const doc = view.state.doc.toString();
        const { from, to } = view.state.selection.main;
        if (from === to && wholeDocWhenEmpty) return { from: 0, to: doc.length, doc, text: doc };
        return { from, to, doc, text: doc.slice(from, to) };
      },
      getPromptPosition: (pos, boxHeight) => {
        const view = viewRef.current;
        const container = containerRef.current;
        if (!view || !container) return null;
        const coords = view.coordsAtPos(Math.min(pos, view.state.doc.length));
        if (!coords) return null;
        const rect = container.getBoundingClientRect();
        const below = coords.bottom - rect.top + 4;
        const top =
          below + boxHeight <= rect.height
            ? below
            : Math.max(4, coords.top - rect.top - boxHeight - 4);
        return { top, left: coords.left - rect.left };
      },
      replaceRange: (range, sqlText, selectInserted = true) => {
        const view = viewRef.current;
        if (!view) return false;
        const doc = view.state.doc.toString();
        // The user may have edited while the request ran; fall back to the current selection
        const { from, to } = doc === range.doc ? range : view.state.selection.main;
        const insert = padInsertion(doc, from, to, sqlText);
        const start = from + insert.indexOf(sqlText);
        view.dispatch({
          changes: { from, to, insert },
          selection: selectInserted
            ? { anchor: start, head: start + sqlText.length }
            : { anchor: start + sqlText.length },
          scrollIntoView: true,
          userEvent: "input.ai"
        });
        view.focus();
        return view.state.doc.toString() !== doc || insert === "";
      },
      setDoc: (next) => {
        const view = viewRef.current;
        if (!view) return;
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: next },
          userEvent: "input.ai"
        });
        view.focus();
      },
      focus: () => viewRef.current?.focus()
    }),
    []
  );

  useEffect(() => {
    if (!containerRef.current) return undefined;

    const view = new EditorView({
      state: EditorState.create({
        doc: value,
        extensions: [
          history(),
          keymap.of([
            {
              key: "Mod-Enter",
              run: (v) => {
                const selection = v.state.selection.main;
                const selectedText = selection.empty
                  ? v.state.doc.toString()
                  : v.state.sliceDoc(selection.from, selection.to);
                onExecuteRef.current(selectedText);
                return true;
              }
            },
            {
              key: "Escape",
              run: () => {
                if (!onEscapeRef.current) return false;
                onEscapeRef.current();
                return true;
              }
            },
            {
              key: "Mod-i",
              run: () => {
                if (!onAskAiRef.current) return false;
                onAskAiRef.current();
                return true;
              }
            },
            ...historyKeymap,
            ...defaultKeymap
          ]),
          maxSqlLength,
          placeholder("Start writing SQL..."),
          sql({ dialect: EDITOR_DIALECTS[sqlDialect] ?? PostgreSQL }),
          infisicalTheme,
          syntaxHighlighting(infisicalHighlight),
          diffCompartment.current.of(diffView(diffAgainst)),
          EditorView.updateListener.of((update: ViewUpdate) => {
            if (update.docChanged) {
              const doc = update.state.doc.toString();
              onChangeRef.current(doc);
              if (update.state.selection.main.empty) {
                onSqlToRunChangeRef.current(doc);
              }
            }
            if (update.selectionSet) {
              const selection = update.state.selection.main;
              if (selection.empty) {
                onSqlToRunChangeRef.current(update.state.doc.toString());
                onSelectionChangeRef.current(false);
              } else {
                onSqlToRunChangeRef.current(update.state.sliceDoc(selection.from, selection.to));
                onSelectionChangeRef.current(true);
              }
            }
          })
        ]
      }),
      parent: containerRef.current
    });

    viewRef.current = view;
    onSqlToRunChangeRef.current(value);

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: diffCompartment.current.reconfigure(diffView(diffAgainst))
    });
  }, [diffAgainst]);

  return <div ref={containerRef} className="h-full w-full" />;
}
