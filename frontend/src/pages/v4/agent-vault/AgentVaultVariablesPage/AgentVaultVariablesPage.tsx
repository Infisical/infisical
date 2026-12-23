import { type ReactNode, useState } from "react";
import { FilterBar } from "@infisical/cipher/patterns/filter-bar";
import { Alert } from "@infisical/cipher/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { DropdownMenuItem, DropdownMenuSeparator } from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, InlineItem, Stack } from "@infisical/cipher/ui/layout";
import { NoResultsState } from "@infisical/cipher/ui/no-results";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { Pagination } from "@infisical/cipher/ui/pagination";
import { Meta } from "@infisical/cipher/ui/text";
import { TooltipProvider } from "@infisical/cipher/ui/tooltip";
import { useParams, useSearch } from "@tanstack/react-router";

import { PageTitle } from "@app/components/PageTitle";
import {
  ProjectPermissionAgentVaultVariableActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { MAX_VARIABLES } from "@app/helpers/agentVaultVariables";
import { copyToClipboard } from "@app/helpers/clipboard";
import {
  AgentVaultOauthStatus,
  AgentVaultVariableScope,
  AgentVaultVariableType
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultOauthVariableSignInStart,
  TAgentVaultVariable
} from "@app/hooks/api/agentVault/types";
import { useAgentVaultCreateIntent } from "@app/hooks/useAgentVaultCreateIntent";
import { useDebounce } from "@app/hooks/useDebounce";
import { useResetPageHelper } from "@app/hooks/useResetPageHelper";

import { useProjectPermission } from "../../access/permissions";
import { failed, saved } from "../../access/toast";
import { usePageSize } from "../../components/use-page-size";
import { useSearchPending } from "../../components/use-search-pending";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { PageLoader } from "../../shell/project-gate";
import { AgentVaultDocs } from "../resources/agent-vault-utils";
import { useOAuthAuthorize } from "../resources/oauth";
import { OAuthVariableSheet } from "../resources/oauth-variable-sheet";
import { OAuthStatusBadge } from "../resources/service-oauth";
import { DateCell, NameList, ServiceIcon } from "../resources/shared";
import { VariableDialog } from "../resources/variable-dialog";

const route = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/variables");
const TABLE = "agentVaultVariablesTable";
const MASK = "\u2022".repeat(8);
const SERVICES_SHOWN = 2;

const revealSlot = (variable: TAgentVaultVariable) => `${variable.id}:${variable.updatedAt}`;

const isOAuthVariable = (variable: TAgentVaultVariable) =>
  variable.type === AgentVaultVariableType.OAuth;

const UsedBy = ({ variable }: { variable: TAgentVaultVariable }) => {
  const services = variable.usedByServices;
  if (!services.length) return <Meta>Unused</Meta>;
  return (
    <NameList
      label={`Services that use ${variable.key}`}
      caption="More services that use this variable."
      shown={SERVICES_SHOWN}
      wrap={false}
      items={services.map((service) => {
        const bundles = service.accessBundles ?? [];
        return {
          id: service.id,
          name: service.name,
          media: <ServiceIcon hostPattern={service.hostPattern} serviceType={service.type} />,
          tooltip: bundles.length
            ? `In ${bundles.map((bundle) => bundle.name).join(", ")}`
            : "Not in an access bundle yet",
          detail: service.hostPattern
        };
      })}
    />
  );
};

const VariableValue = ({
  variableKey,
  value,
  canReveal,
  isRevealing,
  onToggle
}: {
  variableKey: string;
  value: string | undefined;
  canReveal: boolean;
  isRevealing: boolean;
  onToggle: () => void;
}) => (
  <Inline gap={4} align="center" wrap={false}>
    <Meta mono truncate={value !== undefined} title={value}>
      {value ?? MASK}
    </Meta>
    {canReveal && (
      <InlineItem shrink={false}>
        <Button
          variant="ghost"
          size="icon-xs"
          iconOnly
          icon={value === undefined ? "eye" : "eye-off"}
          loading={isRevealing}
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
        >
          {`${value === undefined ? "Reveal" : "Hide"} ${variableKey}`}
        </Button>
      </InlineItem>
    )}
  </Inline>
);

const VariableMenu = ({
  canCopy,
  canAuthorize,
  authorizeLabel,
  isAuthorizing,
  canDelete,
  onCopy,
  onAuthorize,
  onDelete
}: {
  canCopy: boolean;
  canAuthorize: boolean;
  authorizeLabel: string;
  isAuthorizing: boolean;
  canDelete: boolean;
  onCopy: () => void;
  onAuthorize: () => void;
  onDelete: () => void;
}) => (
  <>
    {canCopy && (
      <DropdownMenuItem onSelect={onCopy}>
        <Icon name="copy" />
        Copy value
      </DropdownMenuItem>
    )}
    {canAuthorize && (
      <DropdownMenuItem
        disabledReason={isAuthorizing ? "Wait for the authorization to finish" : undefined}
        onSelect={onAuthorize}
      >
        <Icon name="key" />
        {authorizeLabel}
      </DropdownMenuItem>
    )}
    {(canCopy || canAuthorize) && canDelete && <DropdownMenuSeparator />}
    {canDelete && (
      <DropdownMenuItem variant="destructive" onSelect={onDelete}>
        <Icon name="trash" />
        Delete variable
      </DropdownMenuItem>
    )}
  </>
);

const DeleteVariableDialog = ({
  projectId,
  isPersonal,
  variable,
  onClose
}: {
  projectId: string;
  isPersonal: boolean;
  variable?: TAgentVaultVariable;
  onClose: () => void;
}) => {
  const remove = useV4Adapter("agentVaultResources").useDeleteVariable(projectId);
  const usedBy = variable?.usedByServices ?? [];
  const inUse = usedBy.length > 0;
  let deleteDescription = "Its value is deleted with it. This cannot be undone.";
  if (inUse)
    deleteDescription = isPersonal
      ? `Your personal values for ${usedBy.length === 1 ? "a service use" : `${usedBy.length} services use`} this variable: ${usedBy.map((service) => service.name).join(", ")}. Remove it from ${usedBy.length === 1 ? "the service" : "those services"} before you delete it.`
      : `${usedBy.length === 1 ? "A service uses" : `${usedBy.length} services use`} this variable: ${usedBy.map((service) => service.name).join(", ")}. Remove the reference before you delete it.`;

  return (
    <AlertDialog open={Boolean(variable)} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent tone="danger">
        <AlertDialogHeader>
          <AlertDialogTitle>{`Delete ${variable?.key ?? ""}?`}</AlertDialogTitle>
          <AlertDialogDescription>{deleteDescription}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant={inUse ? "outline" : "ghost"}>
            {inUse ? "Close" : "Cancel"}
          </AlertDialogCancel>
          {!inUse && (
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                if (!variable) return;
                try {
                  await remove.mutateAsync(variable.id);
                  saved(`Variable ${variable.key} deleted`);
                } catch (error) {
                  failed("Failed to delete variable", error);
                }
                onClose();
              }}
            >
              Delete
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};

const VariablesHeader = ({ isPersonal, actions }: { isPersonal: boolean; actions?: ReactNode }) => (
  <PageHeader
    title={isPersonal ? "Personal variables" : "Global variables"}
    description={
      isPersonal
        ? "Values your personal values use in the services that ask each member for one."
        : "Values and OAuth sign-ins that services use in their credentials."
    }
    badges={<DocumentationLink href={AgentVaultDocs.variables} subject="variables" />}
    actions={actions}
  />
);

const retirementText = ({
  isPersonal,
  canAddOAuth
}: {
  isPersonal: boolean;
  canAddOAuth: boolean;
}) => {
  if (isPersonal) {
    return "Your personal variables keep working, but you can no longer add new ones. Enter values directly in your personal values instead.";
  }
  if (canAddOAuth) {
    return "Existing variables keep working, but you can no longer add text variables. Put values directly in a service's credential instead. This project already has OAuth variables, so it can still add more for now.";
  }
  return "Existing variables keep working, but you can no longer add new ones. Put values directly in a service's credential, and give a service that uses OAuth its own sign-in.";
};

const RetirementNotice = ({
  isPersonal,
  canAddOAuth
}: {
  isPersonal: boolean;
  canAddOAuth: boolean;
}) => (
  <Alert
    tone="warn"
    title={isPersonal ? "Personal variables are being retired" : "Variables are being retired"}
    badges={
      <DocumentationLink href={AgentVaultDocs.movingOffVariables} subject="moving off variables" />
    }
  >
    <p>{retirementText({ isPersonal, canAddOAuth })}</p>
  </Alert>
);

const Variables = ({ projectId, scope }: { projectId: string; scope: AgentVaultVariableScope }) => {
  const resources = useV4Adapter("agentVaultResources");
  const reveal = resources.useRevealVariableValue();
  const isPersonal = scope === AgentVaultVariableScope.Personal;
  const { permission } = useProjectPermission(projectId);
  // Personal variables are the caller's own, so only global ones take a permission per action.
  const canGlobal = (action: ProjectPermissionAgentVaultVariableActions) =>
    isPersonal || permission.can(action, ProjectPermissionSub.AgentVaultVariables);
  // Only OAuth variables can still be added here, they are global, and only a project that already has one can add more.
  const { data: oauthVariables } = resources.useVariables(
    projectId,
    { scope: AgentVaultVariableScope.Global, type: AgentVaultVariableType.OAuth, limit: 1 },
    { enabled: !isPersonal }
  );
  const canAddOAuth = !isPersonal && (oauthVariables?.totalCount ?? 0) > 0;
  const canCreate =
    canAddOAuth &&
    permission.can(
      ProjectPermissionAgentVaultVariableActions.Create,
      ProjectPermissionSub.AgentVaultVariables
    );
  const canEdit = canGlobal(ProjectPermissionAgentVaultVariableActions.Edit);
  const canDelete = canGlobal(ProjectPermissionAgentVaultVariableActions.Delete);
  const canReadValue = canGlobal(ProjectPermissionAgentVaultVariableActions.ReadValue);
  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [sort, setSort] = useState<{
    columnId: string;
    direction: "asc" | "desc";
  }>({
    columnId: "key",
    direction: "asc"
  });
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = usePageSize(TABLE, 20);
  const [editing, setEditing] = useState<TAgentVaultVariable>();
  const [oauthSheet, setOAuthSheet] = useState<{
    variable?: TAgentVaultVariable;
    signInStart?: TAgentVaultOauthVariableSignInStart;
  }>();
  const [authorizing, setAuthorizing] = useState<TAgentVaultVariable>();
  const refreshVariables = useV4Adapter("agentVaultOauthVariables").useRefreshVariables(projectId);
  const [deleting, setDeleting] = useState<TAgentVaultVariable>();
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [revealingId, setRevealingId] = useState<string>();
  const searchTerm = debouncedSearch.trim();

  const { data, isPending, isPlaceholderData } = resources.useVariables(projectId, {
    scope,
    search: searchTerm || undefined,
    orderBy: sort.columnId === "serviceCount" ? "serviceCount" : "key",
    orderDirection: sort.direction,
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const searchPending = useSearchPending(debouncedSearch, isPlaceholderData);
  const { data: unfiltered } = resources.useVariables(projectId, {
    scope,
    limit: 1
  });
  const variables = data?.variables ?? [];
  const totalCount = data?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });
  const isAtLimit = (unfiltered?.totalCount ?? 0) >= MAX_VARIABLES;
  const limitReason = `This project can hold at most ${MAX_VARIABLES} global variables. Delete an unused one first.`;
  const openCreate = () => {
    if (!isAtLimit) setOAuthSheet({});
  };
  useAgentVaultCreateIntent(openCreate, canCreate && Boolean(unfiltered));

  const {
    isWaiting: isAuthorizing,
    authorizeVariable,
    cancel: cancelAuthorize
  } = useOAuthAuthorize({
    onAuthorized: () => {
      if (authorizing) saved(`Authorized ${authorizing.key}`);
      setAuthorizing(undefined);
      refreshVariables();
    },
    onFailed: (message) => {
      failed(`Couldn't authorize ${authorizing?.key ?? "the variable"}`, new Error(message));
      setAuthorizing(undefined);
    }
  });

  const openEdit = (variable: TAgentVaultVariable) =>
    isOAuthVariable(variable) ? setOAuthSheet({ variable }) : setEditing(variable);

  const authorize = (variable: TAgentVaultVariable) => {
    if (variable.oauth?.clientId && !variable.oauth.connection) {
      setOAuthSheet({ variable });
      return;
    }
    setAuthorizing(variable);
    authorizeVariable(
      async () => ({ variableId: variable.id }),
      (signInStart) => {
        setAuthorizing(undefined);
        setOAuthSheet({ variable, signInStart });
      }
    );
  };

  const toggleReveal = async (variable: TAgentVaultVariable) => {
    const slot = revealSlot(variable);
    if (revealed[slot] !== undefined) {
      setRevealed((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => id !== slot)));
      return;
    }
    setRevealingId(variable.id);
    try {
      const value = await reveal.mutateAsync(variable.id);
      setRevealed((prev) => ({ ...prev, [slot]: value }));
    } catch (error) {
      failed(`Failed to reveal ${variable.key}`, error);
    } finally {
      setRevealingId(undefined);
    }
  };

  const copyValue = async (variable: TAgentVaultVariable) => {
    let request: Promise<string> | undefined;
    try {
      const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      request = reveal.mutateAsync(variable.id);
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
        await copyToClipboard(await request, trigger);
      } else {
        const blob = request.then((value) => new Blob([value], { type: "text/plain" }));
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
      }
      saved(`Copied the value of ${variable.key}`);
    } catch (error) {
      const isRequestError = await request?.then(() => false).catch(() => true);
      failed(
        isRequestError
          ? `Failed to copy ${variable.key}`
          : "Could not copy the value. Your browser blocked clipboard access.",
        isRequestError ? error : undefined
      );
    }
  };

  const columns: DataTableColumn<TAgentVaultVariable>[] = [
    {
      id: "key",
      header: "Key",
      primary: true,
      mono: true,
      sortable: true,
      width: 280,
      text: (variable) => variable.key,
      render: (variable) => <span title={variable.key}>{variable.key}</span>
    },
    ...(isPersonal
      ? []
      : [
          {
            id: "type",
            header: "Type",
            width: 96,
            render: (variable: TAgentVaultVariable) => (
              <span>{isOAuthVariable(variable) ? "OAuth" : "Text"}</span>
            )
          } satisfies DataTableColumn<TAgentVaultVariable>
        ]),
    {
      id: "value",
      header: "Value",
      grow: true,
      minWidth: 200,
      render: (variable) => {
        if (isOAuthVariable(variable) && isAuthorizing && authorizing?.id === variable.id)
          return (
            <Inline gap={8} align="center" wrap={false}>
              <Meta>Waiting for sign-in...</Meta>
              <Button
                variant="ghost"
                size="xs"
                onClick={(event) => {
                  event.stopPropagation();
                  cancelAuthorize();
                  setAuthorizing(undefined);
                }}
              >
                Cancel
              </Button>
            </Inline>
          );
        return isOAuthVariable(variable) ? (
          <OAuthStatusBadge status={variable.oauth?.status ?? AgentVaultOauthStatus.NotConnected} />
        ) : (
          <VariableValue
            variableKey={variable.key}
            value={revealed[revealSlot(variable)]}
            canReveal={canReadValue}
            isRevealing={revealingId === variable.id}
            onToggle={() => toggleReveal(variable)}
          />
        );
      }
    },
    {
      id: "serviceCount",
      header: "Used by",
      sortable: true,
      width: 304,
      render: (variable) => <UsedBy variable={variable} />
    },
    {
      id: "updated",
      header: "Updated",
      width: 128,
      render: (variable) => <DateCell value={variable.updatedAt} />
    }
  ];

  const hasMenu = canReadValue || canEdit || canDelete;
  const rowActions: DataTableRowActions<TAgentVaultVariable> | undefined =
    canEdit || hasMenu
      ? {
          menuLabel: "Variable options",
          inline: canEdit
            ? [
                {
                  label: "Edit variable",
                  icon: "pencil",
                  onSelect: openEdit
                }
              ]
            : undefined,
          renderMenu: hasMenu
            ? (variable) => (
                <VariableMenu
                  canCopy={canReadValue && !isOAuthVariable(variable)}
                  canAuthorize={
                    canEdit && isOAuthVariable(variable) && !variable.oauth?.redirectUri
                  }
                  authorizeLabel={variable.oauth?.connection ? "Reauthorize" : "Authorize"}
                  isAuthorizing={isAuthorizing}
                  canDelete={canDelete}
                  onCopy={() => copyValue(variable)}
                  onAuthorize={() => authorize(variable)}
                  onDelete={() => setDeleting(variable)}
                />
              )
            : undefined
        }
      : undefined;

  const createAction = canCreate && (
    <Button
      variant="accent"
      icon="plus"
      disabledReason={isAtLimit ? limitReason : undefined}
      onClick={openCreate}
    >
      Create OAuth variable
    </Button>
  );

  return (
    <Stack gap={24}>
      <VariablesHeader isPersonal={isPersonal} actions={createAction} />
      <RetirementNotice isPersonal={isPersonal} canAddOAuth={canAddOAuth} />
      <FilterBar
        label={isPersonal ? "Personal variable filters" : "Global variable filters"}
        searchValue={search}
        search={
          <Input
            icon="search"
            aria-label="Search variables"
            placeholder="Search variables..."
            slashShortcut
            maxLength={255}
            value={search}
            pending={searchPending.search}
            onClear={() => {
              setSearch("");
              setPage(1);
            }}
            clearLabel="Clear search"
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(1);
            }}
          />
        }
      />
      <DataTable
        label={isPersonal ? "Personal variables" : "Global variables"}
        rows={variables}
        columns={columns}
        loading={isPending}
        refreshing={searchPending.results}
        getRowId={(variable) => variable.id}
        rowLabel={(variable) => variable.key}
        rowActions={rowActions}
        sort={sort}
        onSortChange={(next) => {
          setSort(next);
          setPage(1);
        }}
        empty={
          searchTerm ? (
            <NoResultsState onClear={() => setSearch("")} />
          ) : (
            <EmptyState
              size="sm"
              media="bare"
              icon="braces"
              title={isPersonal ? "No personal variables" : "No global variables"}
              description={
                isPersonal
                  ? "Enter values directly in your personal values instead."
                  : "Put values directly in a service's credential instead."
              }
            />
          )
        }
        pagination={
          totalCount > 0 ? (
            <Pagination
              label="Variable pages"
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
      {editing && (
        <VariableDialog
          key={editing.id}
          projectId={projectId}
          scope={scope}
          variable={editing}
          onOpenChange={(open) => !open && setEditing(undefined)}
        />
      )}
      {oauthSheet && (
        <OAuthVariableSheet
          key={oauthSheet.variable?.id ?? "new"}
          projectId={projectId}
          variable={oauthSheet.variable}
          signInStart={oauthSheet.signInStart}
          onOpenChange={(open) => !open && setOAuthSheet(undefined)}
        />
      )}
      <DeleteVariableDialog
        projectId={projectId}
        isPersonal={isPersonal}
        variable={deleting}
        onClose={() => setDeleting(undefined)}
      />
    </Stack>
  );
};

// The sidebar picks the scope: Personal variables under My resources, Global variables under Administration. Which
// one a link opens depends on the caller's permissions, so the page waits for them.
export const AgentVaultVariablesPage = () => {
  const { projectId } = useParams({ from: route });
  const { selectedTab } = useSearch({ from: route });
  const { permission, isPending } = useProjectPermission(projectId);
  if (isPending)
    return (
      <>
        <PageTitle title="Variables" />
        <PageLoader label="Loading variables" />
      </>
    );
  const canReadGlobalVariables = permission.can(
    ProjectPermissionAgentVaultVariableActions.Read,
    ProjectPermissionSub.AgentVaultVariables
  );
  const scope =
    canReadGlobalVariables && selectedTab === AgentVaultVariableScope.Global
      ? AgentVaultVariableScope.Global
      : AgentVaultVariableScope.Personal;
  const isPersonal = scope === AgentVaultVariableScope.Personal;

  return (
    <TooltipProvider>
      <PageTitle title={isPersonal ? "Personal Variables" : "Global Variables"} />
      <Variables key={`${projectId}:${scope}`} projectId={projectId} scope={scope} />
    </TooltipProvider>
  );
};
