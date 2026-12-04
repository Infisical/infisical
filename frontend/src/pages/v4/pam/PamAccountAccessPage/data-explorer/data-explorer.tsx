import {
  type ComponentProps,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState
} from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import type { CodeEditorDialect } from "@infisical/cipher/ui/code-editor";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@infisical/cipher/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@infisical/cipher/ui/tabs";
import { TableIcon, TerminalSquareIcon } from "lucide-react";

import { PamAccountType, type TPamAccount } from "@app/hooks/api/pam";

import { toast } from "../../../access/toast";
import { AccessCard, AccessFailed, AccessPending } from "../access-gate";
import { BrowseGrid, type BrowseGridHandle } from "./browse-grid";
import type { SchemaInfo, TableInfo } from "./protocol";
import { QueryPanel } from "./query-panel";
import { ExplorerSidebar } from "./sidebar";
import type { SqlDialect } from "./sql";
import { useDataExplorerSession } from "./use-session";
import { MAX_TABS, useQueryTabs } from "./use-tabs";

import styles from "./data-explorer.module.css";

const EDITOR_DIALECT: Partial<Record<PamAccountType, CodeEditorDialect>> = {
  [PamAccountType.CockroachDB]: "cockroachdb",
  [PamAccountType.MySQL]: "mysql",
  [PamAccountType.Snowflake]: "snowflake",
  [PamAccountType.ClickHouse]: "clickhouse"
};

const SQL_DIALECT: Partial<Record<PamAccountType, SqlDialect>> = {
  [PamAccountType.MySQL]: "mysql",
  [PamAccountType.Snowflake]: "snowflake",
  [PamAccountType.ClickHouse]: "clickhouse",
  [PamAccountType.MsSQL]: "mssql"
};

const defaultSchemaFor = (account: TPamAccount, dialect: SqlDialect) => {
  const details = account.connectionDetails as { database?: string; schema?: string } | null;
  if (dialect === "mysql") return details?.database ?? "";
  if (dialect === "snowflake") return details?.schema ?? "PUBLIC";
  if (dialect === "clickhouse") return details?.database ?? "default";
  if (dialect === "mssql") return "dbo";
  return details?.schema ?? "public";
};

// Postgres resolves the schema exactly and falls back to public, like the session's search path,
// so the sidebar and queries that don't name a schema land in the same place
const resolveActiveSchema = (schemas: SchemaInfo[], wanted: string, dialect: SqlDialect) => {
  const isPostgres = dialect === "postgres";
  const matched = schemas.find(({ name }) =>
    isPostgres ? name === wanted : name.toLowerCase() === wanted.toLowerCase()
  );
  if (matched) return { name: matched.name, matched: true };
  const fallback = (isPostgres && schemas.find(({ name }) => name === "public")) || schemas[0];
  return { name: fallback?.name, matched: false };
};

export const DataExplorer = ({
  account,
  reason,
  mfaSessionId
}: {
  account: TPamAccount;
  reason?: string;
  mfaSessionId?: string;
}) => {
  const dialect = SQL_DIALECT[account.accountType] ?? "postgres";
  const editorDialect = EDITOR_DIALECT[account.accountType] ?? "postgres";
  const defaultSchema = defaultSchemaFor(account, dialect);

  const [schemas, setSchemas] = useState<SchemaInfo[]>([]);
  const [selectedSchema, setSelectedSchema] = useState(defaultSchema);
  const [loadedTables, setLoadedTables] = useState<{ schema: string; items: TableInfo[] }>({
    schema: defaultSchema,
    items: []
  });
  const tables = loadedTables.schema === selectedSchema ? loadedTables.items : [];
  const [isLoadingSchemas, setIsLoadingSchemas] = useState(false);
  const [isLoadingTables, setIsLoadingTables] = useState(false);
  const [ended, setEnded] = useState<{ reason: string | null } | null>(null);
  const tablesRequestRef = useRef(0);
  const tabActionsRef = useRef<{
    markConnectionDead: (connectionId: string) => void;
    resetTabs: () => void;
    openQueryTab: () => Promise<string | null>;
  } | null>(null);
  const defaultTabOpenedRef = useRef(false);

  const session = useDataExplorerSession({
    accountId: account.id,
    reason,
    onSessionEnd: (endReason) => setEnded({ reason: endReason ?? null }),
    onConnectionClosed: (connectionId) => tabActionsRef.current?.markConnectionDead(connectionId),
    onReconnected: () => {
      tabActionsRef.current?.resetTabs();
      defaultTabOpenedRef.current = true;
      tabActionsRef.current?.openQueryTab().catch(() => {});
    }
  });
  const {
    isConnected,
    isConnecting,
    connect,
    disconnect,
    reconnect,
    fetchSchemas,
    fetchTables,
    executeQuery
  } = session;

  const tabs = useQueryTabs({
    openConnection: session.openConnection,
    closeConnection: session.closeConnection,
    fetchTableDetail: session.fetchTableDetail
  });
  useLayoutEffect(() => {
    tabActionsRef.current = tabs;
  });
  const { openQueryTab, openBrowseTab, resetTabs, refreshBrowseTab } = tabs;

  const gridHandlesRef = useRef(new Map<string, BrowseGridHandle>());
  const [closingTabId, setClosingTabId] = useState<string | null>(null);
  const closeGuard = useDiscardChangesGuard({
    isDirty: true,
    onDiscard: () => {
      if (closingTabId) tabs.closeTab(closingTabId);
      setClosingTabId(null);
    }
  });
  const closeHintId = useId();
  const [isTableDrawerOpen, setIsTableDrawerOpen] = useState(false);
  const requestCloseTab = (tab: (typeof tabs.tabs)[number]) => {
    const hasInput =
      tab.kind === "query"
        ? tab.sql.trim() !== ""
        : (gridHandlesRef.current.get(tab.id)?.hasStagedChanges() ?? false);
    if (!hasInput || tab.isDead) {
      tabs.closeTab(tab.id);
      return;
    }
    setClosingTabId(tab.id);
    closeGuard.requestDiscard();
  };

  const startedRef = useRef(false);
  useEffect(() => {
    if (!startedRef.current) {
      startedRef.current = true;
      connect(mfaSessionId);
    }
    return () => disconnect();
    // Connects once per mount; the session keeps its own refs current
  }, []);

  const loadTables = useCallback(
    async (schema: string) => {
      tablesRequestRef.current += 1;
      const request = tablesRequestRef.current;
      setIsLoadingTables(true);
      try {
        const result = await fetchTables(schema);
        if (request === tablesRequestRef.current) setLoadedTables({ schema, items: result });
      } catch {
        // The session reports a failed request
      } finally {
        if (request === tablesRequestRef.current) setIsLoadingTables(false);
      }
    },
    [fetchTables]
  );

  const loadSchemas = useCallback(
    async (keepSelected = false) => {
      setIsLoadingSchemas(true);
      try {
        const result = await fetchSchemas();
        setSchemas(result);
        const resolved = resolveActiveSchema(result, selectedSchema, dialect);
        const activeSchema = resolved.name ?? defaultSchema;
        if (!resolved.matched && result.length > 0)
          toast({
            title: `Schema "${selectedSchema}" was not found`,
            description: `Browsing "${activeSchema}" instead.`
          });
        if (activeSchema !== selectedSchema && result.length > 0 && !keepSelected)
          setSelectedSchema(activeSchema);
        if (result.length > 0) await loadTables(activeSchema);
      } catch {
        // The session reports a failed request
      } finally {
        setIsLoadingSchemas(false);
      }
    },
    [fetchSchemas, loadTables, selectedSchema, defaultSchema, dialect]
  );

  const wasConnectedRef = useRef(false);
  useEffect(() => {
    if (!isConnected) {
      wasConnectedRef.current = false;
      return;
    }
    if (wasConnectedRef.current) return;
    wasConnectedRef.current = true;
    (async () => {
      await loadSchemas();
      if (!defaultTabOpenedRef.current) {
        defaultTabOpenedRef.current = true;
        await openQueryTab();
      }
    })().catch(() => {});
  }, [isConnected]);

  const handleReconnect = () => {
    setEnded(null);
    setSchemas([]);
    setLoadedTables((loaded) => ({ ...loaded, items: [] }));
    resetTabs();
    reconnect();
  };

  if (isConnecting && !isConnected)
    return <AccessPending title="Connecting" label="Connecting to database" />;

  if (session.mfa)
    return session.mfa.verifying ? (
      <AccessPending
        title="MFA verification"
        label="Waiting for verification in the pop-up window"
      />
    ) : (
      <AccessCard
        title="MFA verification required"
        footer={<Button onClick={session.verifyMfa}>Verify MFA</Button>}
      />
    );

  if (session.error && !isConnected)
    return <AccessFailed message={session.error} onRetry={handleReconnect} />;

  if (ended && !isConnected)
    return (
      <AccessCard
        title="Disconnected"
        footer={
          <Button variant="outline" icon="sync" onClick={handleReconnect}>
            Reconnect
          </Button>
        }
      >
        {ended.reason ?? "The database connection was closed."}
      </AccessCard>
    );

  const active = tabs.tabs.find(({ id }) => id === tabs.activeTabId);
  const activeTable =
    active?.kind === "browse" ? { schema: active.schema, table: active.table } : null;
  const newTabReason = tabs.atTabLimit ? `Tab limit (${MAX_TABS}) reached` : undefined;

  const sidebarProps: ComponentProps<typeof ExplorerSidebar> = {
    schemas,
    selectedSchema,
    onSchemaChange: (schema) => {
      setSelectedSchema(schema);
      loadTables(schema);
    },
    tables,
    activeTable,
    onTableOpen: (table, options) => {
      openBrowseTab(selectedSchema, table, options).catch(() => {});
    },
    isLoadingSchemas,
    isLoadingTables,
    disabled: tabs.isOpeningTab
  };

  return (
    <div
      className={styles.explorer}
      style={{ border: "var(--cipher-size-control-border) solid var(--cipher-line-soft)" }}
    >
      <div className={styles.fill}>
        <div className={styles.sidebarPane}>
          <ExplorerSidebar {...sidebarProps} />
        </div>
        <Sheet open={isTableDrawerOpen} onOpenChange={setIsTableDrawerOpen}>
          <SheetContent side="left" size="sm">
            <SheetHeader>
              <SheetTitle>Tables</SheetTitle>
            </SheetHeader>
            <div className={styles.drawer}>
              <ExplorerSidebar
                {...sidebarProps}
                onTableOpen={(table, options) => {
                  setIsTableDrawerOpen(false);
                  sidebarProps.onTableOpen(table, options);
                }}
              />
            </div>
          </SheetContent>
        </Sheet>
        <div className={styles.fillColumn}>
          <div className={styles.tabStrip}>
            <span className={styles.tablesButton}>
              <Button
                variant="outline"
                size="sm"
                icon={TableIcon}
                aria-haspopup="dialog"
                aria-expanded={isTableDrawerOpen}
                onClick={() => setIsTableDrawerOpen(true)}
              >
                Tables
              </Button>
            </span>
            <div style={{ flex: "0 1 auto", minWidth: 0, overflowX: "auto" }}>
              {tabs.tabs.length > 0 && (
                <Tabs value={tabs.activeTabId ?? undefined} onChange={tabs.setActiveTab}>
                  <TabsList aria-label="Open tabs">
                    {tabs.tabs.map((tab) => (
                      <TabsTrigger
                        key={tab.id}
                        value={tab.id}
                        aria-keyshortcuts="Delete Backspace"
                        aria-describedby={closeHintId}
                        className={tab.isDead ? styles.deadTab : undefined}
                        onKeyDown={(event) => {
                          if (event.key !== "Delete" && event.key !== "Backspace") return;
                          event.preventDefault();
                          requestCloseTab(tab);
                        }}
                        onMouseDown={(event) => {
                          if (event.button === 1) event.preventDefault();
                        }}
                        onAuxClick={(event) => {
                          if (event.button === 1) requestCloseTab(tab);
                        }}
                      >
                        <Icon icon={tab.kind === "browse" ? TableIcon : TerminalSquareIcon} />
                        {tab.title}
                        <span
                          aria-hidden
                          className={styles.tabClose}
                          onPointerDown={(event) => {
                            event.stopPropagation();
                            event.preventDefault();
                          }}
                          onMouseDown={(event) => {
                            event.stopPropagation();
                            event.preventDefault();
                          }}
                          onClick={(event) => {
                            event.stopPropagation();
                            requestCloseTab(tab);
                          }}
                        >
                          <Icon name="x" />
                        </span>
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
              )}
              <span id={closeHintId} className="sr-only">
                Press Delete or Backspace to close the tab
              </span>
            </div>
            <Button
              variant="outline"
              size="sm"
              icon="plus"
              loading={tabs.isOpeningTab}
              disabledReason={newTabReason}
              onClick={() => {
                openQueryTab().catch(() => {});
              }}
            >
              New query
            </Button>
          </div>
          {tabs.tabs.map((tab) => {
            let content;
            if (tab.isDead)
              content = (
                <EmptyState
                  icon="alert"
                  title="This connection was closed and can't be reused"
                  actions={
                    <Button variant="outline" onClick={() => tabs.closeTab(tab.id)}>
                      Close tab
                    </Button>
                  }
                />
              );
            else if (tab.kind === "browse")
              content = (
                <BrowseGrid
                  tableDetail={tab.tableDetail}
                  tableType={tables.find(({ name }) => name === tab.table)?.tableType}
                  schema={tab.schema}
                  table={tab.table}
                  connectionId={tab.connectionId}
                  executeQuery={executeQuery}
                  dialect={dialect}
                  ref={(handle) => {
                    if (handle) gridHandlesRef.current.set(tab.id, handle);
                    return () => {
                      gridHandlesRef.current.delete(tab.id);
                    };
                  }}
                  onRefresh={() =>
                    Promise.all([
                      refreshBrowseTab(tab.id),
                      loadSchemas(true),
                      loadTables(selectedSchema)
                    ]).then(() => undefined)
                  }
                />
              );
            else
              content = (
                <QueryPanel
                  tab={tab}
                  dialect={editorDialect}
                  executeQuery={executeQuery}
                  cancelQuery={session.cancelQuery}
                  onSqlChange={(sql) => tabs.updateTabSql(tab.id, sql)}
                  onTransactionStateChange={(open) => tabs.setTabTransactionOpen(tab.id, open)}
                />
              );
            return (
              <div key={tab.id} hidden={tab.id !== tabs.activeTabId} className={styles.fill}>
                {content}
              </div>
            );
          })}
          {tabs.tabs.length === 0 && (
            <EmptyState
              icon={TerminalSquareIcon}
              title="No tabs open"
              actions={
                <Button
                  variant="outline"
                  icon="plus"
                  loading={tabs.isOpeningTab}
                  onClick={() => {
                    openQueryTab().catch(() => {});
                  }}
                >
                  New query
                </Button>
              }
            />
          )}
        </div>
      </div>
      <div className={styles.statusBar}>
        <span>{`${tables.length} ${tables.length === 1 ? "table" : "tables"} in ${selectedSchema}`}</span>
        <span>{`Account ${account.name}`}</span>
      </div>
      <DiscardChangesAlertDialog
        {...closeGuard.discardDialogProps}
        title="Close this tab?"
        description={
          tabs.tabs.find(({ id }) => id === closingTabId)?.kind === "query"
            ? "The query in this tab will be lost."
            : "Your staged edits to this table will be lost."
        }
      />
    </div>
  );
};
