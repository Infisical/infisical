import { useState } from "react";
import type { DataTableColumn } from "@infisical/cipher/ui/data-table";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { Meta } from "@infisical/cipher/ui/text";

import { isSelfReportedMcpApp, mcpAppLabel } from "@app/helpers/agentVaultMcpApps";
import {
  AgentVaultSessionScope,
  AgentVaultSessionSource,
  AgentVaultSessionStatus
} from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultSession } from "@app/hooks/api/agentVault/types";
import { useResetPageHelper } from "@app/hooks/useResetPageHelper";

import { usePageSize } from "../../components/use-page-size";
import { useV4Adapter } from "../../data/adapters";
import { appOf } from "../AgentVaultSessionsPage/sessions";
import { McpAppMedia, SelfReportedBadge } from "../resources/mcp-app";
import { DateCell } from "../resources/shared";

const PAGE_SIZES = [10, 20, 50, 100];

type TApp = NonNullable<TAgentVaultSession["client"]>;

// Every row comes from a list filtered to app sessions, so each has its app.
export const appOfRow = (session: TAgentVaultSession) => appOf(session) as TApp;

export const useConnections = (orgId: string, projectId: string, scope: AgentVaultSessionScope) => {
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize(
    scope === AgentVaultSessionScope.All
      ? "agentVaultConnectedAppsTable"
      : "agentVaultMyConnectedAppsTable",
    20
  );
  const { data, isPending, error } = useV4Adapter("agentVault").useSessions(orgId, projectId, {
    scope,
    sources: [AgentVaultSessionSource.App],
    statuses: [AgentVaultSessionStatus.Active],
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const rows = (data?.sessions ?? []).filter((session) => appOf(session));
  const totalCount = data?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });
  const pagination =
    totalCount > 0 ? (
      <Pagination
        label="Connection pages"
        variant="compact"
        page={page}
        onPageChange={setPage}
        total={totalCount}
        pageSize={perPage}
        pageSizeOptions={PAGE_SIZES}
        onPageSizeChange={(next) => {
          setPerPage(next);
          setPage(1);
        }}
      />
    ) : undefined;
  return { rows, isPending, isLoadFailed: Boolean(error) && !data, pagination };
};

export const loadFailed = (
  <EmptyState
    ghost={false}
    size="sm"
    media="bare"
    icon="alert"
    title="Couldn't load connections"
    description="Refresh the page to try again."
  />
);

export const appColumn: DataTableColumn<TAgentVaultSession> = {
  id: "app",
  header: "App",
  primary: true,
  grow: true,
  minWidth: 200,
  text: (row) => mcpAppLabel(appOfRow(row)),
  media: (row) => <McpAppMedia app={appOfRow(row)} />,
  render: (row) => appOfRow(row).name,
  badges: (row) => (isSelfReportedMcpApp(appOfRow(row)) ? <SelfReportedBadge /> : null),
  // The host tells a lookalike apart, so a self-named app always shows it.
  secondary: (row) => {
    const app = appOfRow(row);
    return isSelfReportedMcpApp(app) ? <Meta mono={false}>{app.host}</Meta> : undefined;
  }
};

export const connectedColumn: DataTableColumn<TAgentVaultSession> = {
  id: "connected",
  header: "Connected",
  width: 144,
  render: (row) => <DateCell value={row.createdAt} />
};
