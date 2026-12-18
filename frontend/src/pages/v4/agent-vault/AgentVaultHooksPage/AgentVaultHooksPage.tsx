import { useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, InlineGrow, Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { RowButton } from "@infisical/cipher/ui/row-link";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useParams } from "@tanstack/react-router";

import { AgentVaultHooksUpgradeIntent } from "@app/components/license/UpgradeGate/upgrade-intents";
import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultHookActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import type { TAgentVaultHook } from "@app/hooks/api/agentVault/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { useAgentVaultSheetState } from "@app/hooks/useAgentVaultSheetState";
import { useDebounce } from "@app/hooks/useDebounce";
import { useResetPageHelper } from "@app/hooks/useResetPageHelper";

import { useProjectPermission } from "../../access/permissions";
import { AccessRestricted, projectPermission } from "../../access/ui";
import { usePageSize } from "../../components/use-page-size";
import { useV4Adapter } from "../../data/adapters";
import { useUpgradeGate } from "../../license";
import { v4Path } from "../../links";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { DeleteHookDialog, HookFormSheet, HookUsedBy, HookViewSheet } from "../resources/hooks";
import { descriptionLine } from "../resources/shared";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/hooks");
const TABLE = "agentVaultHooksTable";

export const Hooks = ({
  orgId,
  projectId,
  embedded
}: {
  orgId: string;
  projectId: string;
  embedded?: boolean;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const { permission } = useProjectPermission(projectId);
  const can = (action: ProjectPermissionAgentVaultHookActions) =>
    permission.can(action, ProjectPermissionSub.AgentVaultHooks);
  const canCreate = can(ProjectPermissionAgentVaultHookActions.Create);
  const canEdit = can(ProjectPermissionAgentVaultHookActions.Edit);
  const canDelete = can(ProjectPermissionAgentVaultHookActions.Delete);
  const { data: subscription } = useV4Adapter("shell").useSubscription(orgId);
  const isOnPlan = subscription?.agentVaultHooks !== false;
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  const { id: hookId, openSheet, closeSheet } = useAgentVaultSheetState("hookId");
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize(TABLE, 20);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<TAgentVaultHook>();
  const searchTerm = debouncedSearch.trim();

  const startCreate = () => {
    if (isOnPlan) setCreating(true);
    else openUpgradeGate({ intent: AgentVaultHooksUpgradeIntent, paywallKey: "agent-vault.hooks" });
  };
  useAgentVaultCreateIntent(startCreate, canCreate && Boolean(subscription));

  const {
    data,
    isPending,
    error: loadError,
    refetch
  } = resources.useHooks(projectId, {
    search: searchTerm || undefined,
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const hooks = data?.hooks ?? [];
  const totalCount = data?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });
  const openHook = resources.useHook(projectId, hookId ?? "");

  const columns: DataTableColumn<TAgentVaultHook>[] = [
    {
      id: "name",
      header: "Name",
      primary: true,
      grow: true,
      minWidth: 240,
      text: (hook) => hook.name,
      secondary: (hook) => descriptionLine(hook.description),
      render: (hook) => (
        <RowButton title={hook.name} onClick={() => openSheet(hook.id)}>
          {hook.name}
        </RowButton>
      )
    },
    {
      id: "url",
      header: "URL",
      mono: true,
      width: 400,
      text: (hook) => hook.url
    },
    {
      id: "usedBy",
      header: "Used by",
      width: 304,
      render: (hook) => <HookUsedBy usedBy={hook.usedBy} />
    }
  ];

  const rowActions: DataTableRowActions<TAgentVaultHook> = {
    menuLabel: "Hook options",
    inline: [
      canEdit
        ? { label: "Edit hook", icon: "pencil", onSelect: (hook) => openSheet(hook.id) }
        : { label: "View hook", icon: "eye", onSelect: (hook) => openSheet(hook.id) }
    ],
    renderMenu: canDelete
      ? (hook) => (
          <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(hook)}>
            <Icon name="trash" />
            Delete hook
          </DropdownMenuItem>
        )
      : undefined
  };

  const renderSheet = () => {
    if (!hookId) return null;
    if (canEdit && openHook.data)
      return (
        <HookFormSheet
          key={openHook.data.id}
          projectId={projectId}
          hook={openHook.data}
          onOpenChange={(open) => !open && closeSheet()}
        />
      );
    return (
      <HookViewSheet
        orgId={orgId}
        projectId={projectId}
        hook={openHook.data}
        loading={openHook.isPending}
        onOpenChange={(open) => !open && closeSheet()}
      />
    );
  };
  let empty = (
    <EmptyState
      size="sm"
      media="bare"
      icon="webhook"
      title="No hooks yet"
      description="A hook lets your server allow or refuse each request before the proxy sends it. Pick one on a service."
      actions={
        canCreate ? (
          <Button variant="outline" icon="plus" onClick={startCreate}>
            Create hook
          </Button>
        ) : undefined
      }
    />
  );
  if (loadError && !data)
    empty = (
      <EmptyState
        ghost={false}
        size="sm"
        media="bare"
        icon="alert"
        title="Couldn't load hooks"
        actions={
          refetch ? (
            <Button variant="outline" onClick={() => refetch()}>
              Try again
            </Button>
          ) : undefined
        }
      />
    );
  else if (searchTerm) empty = <NoResultsState onClear={() => setSearch("")} />;

  return (
    <>
      <Stack gap={24}>
        {!embedded && (
          <PageHeader
            title="Hooks"
            description="Let your own server allow or refuse requests from an agent."
            badges={<DocumentationLink href={AgentVaultDocs.hooks} subject="hooks" />}
            actions={
              canCreate ? (
                <Button variant="accent" icon="plus" onClick={startCreate}>
                  Create hook
                </Button>
              ) : undefined
            }
          />
        )}
        <Inline gap={12} align="center">
          <InlineGrow>
            <FilterBar
              label="Hook filters"
              searchValue={search}
              search={
                <Input
                  icon="search"
                  aria-label="Search hooks"
                  placeholder="Search hooks..."
                  slashShortcut
                  maxLength={255}
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setPage(1);
                  }}
                />
              }
            />
          </InlineGrow>
          {embedded && canCreate && (
            <Button variant="accent" icon="plus" onClick={startCreate}>
              Create hook
            </Button>
          )}
        </Inline>
        <DataTable
          label="Hooks"
          rows={hooks}
          columns={columns}
          loading={isPending}
          getRowId={(hook) => hook.id}
          rowLabel={(hook) => hook.name}
          rowActions={rowActions}
          focusedRowId={hookId}
          stackBelow={640}
          empty={empty}
          pagination={
            totalCount > 0 ? (
              <Pagination
                label="Hook pages"
                variant="compact"
                page={page}
                onPageChange={setPage}
                total={totalCount}
                pageSize={perPage}
                pageSizeOptions={[10, 20, 50, 100]}
                onPageSizeChange={(next) => {
                  setPerPage(next);
                  setPage(1);
                }}
              />
            ) : undefined
          }
        />
      </Stack>
      {creating && <HookFormSheet projectId={projectId} onOpenChange={setCreating} />}
      {renderSheet()}
      <DeleteHookDialog
        projectId={projectId}
        hook={deleting}
        onOpenChange={(open) => !open && setDeleting(undefined)}
        onDeleted={() => {
          if (deleting?.id === hookId) closeSheet();
        }}
      />
      {upgradeGate}
    </>
  );
};

export const AgentVaultHooksPage = () => {
  const { orgId, projectId } = useParams({ from: route });
  const { permission, isPending } = useProjectPermission(projectId);
  const canRead = permission.can(
    ProjectPermissionAgentVaultHookActions.Read,
    ProjectPermissionSub.AgentVaultHooks
  );
  return (
    <TooltipProvider>
      <PageTitle title="Hooks" />
      {isPending || canRead ? (
        <Hooks key={projectId} orgId={orgId} projectId={projectId} />
      ) : (
        <AccessRestricted
          missing={[
            projectPermission(
              ProjectPermissionAgentVaultHookActions.Read,
              ProjectPermissionSub.AgentVaultHooks
            )
          ]}
        />
      )}
    </TooltipProvider>
  );
};
