import { useState } from "react";
import { EyeIcon, MoreHorizontalIcon, PencilIcon, SearchIcon, TrashIcon } from "lucide-react";

import { DeleteHookDialog } from "@app/components/agent-vault/hooks/DeleteHookDialog";
import { HookSheet } from "@app/components/agent-vault/hooks/HookSheet";
import { ServiceIcon } from "@app/components/agent-vault/ServiceIconStack";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DocumentationLinkBadge,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  OverflowBadgeList,
  Pagination,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@app/components/v3";
import {
  ProjectPermissionAgentVaultHookActions,
  ProjectPermissionSub,
  useProject,
  useProjectPermission
} from "@app/context";
import {
  getUserTablePreference,
  PreferenceKey,
  setUserTablePreference
} from "@app/helpers/userTablePreferences";
import { useDebounce, useResetPageHelper } from "@app/hooks";
import { useGetAgentVaultHook, useListAgentVaultHooks } from "@app/hooks/api/agentVault";
import { TAgentVaultHook } from "@app/hooks/api/agentVault/types";

import { AgentVaultDocsUrls } from "../../agent-vault-docs-urls";

const renderServiceIcon = (service: TAgentVaultHook["usedBy"][number]) => (
  <ServiceIcon hostPattern={service.hostPattern} serviceType={service.type} className="size-4" />
);

const UsedByBadges = ({ usedBy }: { usedBy: TAgentVaultHook["usedBy"] }) => {
  if (usedBy.length === 0) return <span className="text-sm text-muted">Unused</span>;

  return (
    <OverflowBadgeList
      items={usedBy}
      getKey={(service) => service.id}
      getLabel={(service) => service.name}
      getIcon={renderServiceIcon}
      getTooltip={(service) => service.hostPattern ?? undefined}
    />
  );
};

const HooksTable = () => {
  const { projectId } = useProject();
  const { permission } = useProjectPermission();
  const canEdit = permission.can(
    ProjectPermissionAgentVaultHookActions.Edit,
    ProjectPermissionSub.AgentVaultHooks
  );
  const canDelete = permission.can(
    ProjectPermissionAgentVaultHookActions.Delete,
    ProjectPermissionSub.AgentVaultHooks
  );

  const [search, setSearch] = useState("");
  const [debouncedSearch] = useDebounce(search);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(() =>
    getUserTablePreference("agentVaultHooksTable", PreferenceKey.PerPage, 20)
  );
  const [openHookId, setOpenHookId] = useState<string | null>(null);
  const [hookToDelete, setHookToDelete] = useState<TAgentVaultHook | null>(null);

  const searchTerm = debouncedSearch.trim();
  const [pagedSearchTerm, setPagedSearchTerm] = useState(searchTerm);
  if (pagedSearchTerm !== searchTerm) {
    setPagedSearchTerm(searchTerm);
    setPage(1);
  }
  const { data, isPending } = useListAgentVaultHooks(projectId, {
    search: searchTerm || undefined,
    limit: perPage,
    offset: (page - 1) * perPage
  });
  const displayed = data?.hooks ?? [];
  const totalCount = data?.totalCount ?? 0;
  useResetPageHelper({ totalCount, offset: (page - 1) * perPage, setPage });
  const hasHooks = totalCount > 0 || Boolean(searchTerm);

  const { data: openHook, isPending: isOpenHookPending } = useGetAgentVaultHook(
    projectId,
    openHookId ?? ""
  );

  return (
    <>
      {hasHooks && (
        <InputGroup>
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            aria-label="Search hooks"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search hooks..."
          />
        </InputGroup>
      )}

      {!isPending && displayed.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>{hasHooks ? "No hooks match your search" : "No hooks yet"}</EmptyTitle>
            <EmptyDescription>
              {hasHooks
                ? "Try a different search term."
                : "Add a hook to a service from its Hook step."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="flex flex-col gap-2">
          <div className="max-h-[60vh] thin-scrollbar overflow-y-auto rounded-md border border-border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead isTruncatable className="w-1/4">
                    Name
                  </TableHead>
                  <TableHead isTruncatable className="w-2/5">
                    URL
                  </TableHead>
                  <TableHead isTruncatable>Used By</TableHead>
                  <TableHead variant="action" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {isPending &&
                  Array.from({ length: 3 }).map((_, index) => (
                    // eslint-disable-next-line react/no-array-index-key
                    <TableRow key={`hook-skeleton-${index}`}>
                      {Array.from({ length: 3 }).map((__, cell) => (
                        // eslint-disable-next-line react/no-array-index-key
                        <TableCell key={`hook-skeleton-${index}-${cell}`}>
                          <Skeleton className="h-4 w-full" />
                        </TableCell>
                      ))}
                      <TableCell variant="action" />
                    </TableRow>
                  ))}
                {!isPending &&
                  displayed.map((hook) => (
                    <TableRow
                      key={hook.id}
                      className="cursor-pointer"
                      tabIndex={0}
                      onClick={() => setOpenHookId(hook.id)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          setOpenHookId(hook.id);
                        }
                      }}
                    >
                      <TableCell isTruncatable>
                        <div className="flex items-center gap-2.5">
                          <span className="truncate" title={hook.name}>
                            {hook.name}
                          </span>
                          {hook.description && (
                            <span
                              className="min-w-0 flex-1 truncate text-sm text-muted"
                              title={hook.description}
                            >
                              {hook.description}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        <span className="block max-w-72 truncate text-sm" title={hook.url}>
                          {hook.url}
                        </span>
                      </TableCell>
                      <TableCell>
                        <UsedByBadges usedBy={hook.usedBy} />
                      </TableCell>
                      <TableCell variant="action">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <IconButton
                              variant="ghost"
                              size="xs"
                              aria-label="Open hook actions"
                              onClick={(event) => event.stopPropagation()}
                            >
                              <MoreHorizontalIcon />
                            </IconButton>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent
                            sideOffset={2}
                            align="end"
                            onClick={(event) => event.stopPropagation()}
                          >
                            <DropdownMenuItem onClick={() => setOpenHookId(hook.id)}>
                              {canEdit ? <PencilIcon /> : <EyeIcon />}
                              {canEdit ? "Edit Hook" : "View Hook"}
                            </DropdownMenuItem>
                            {canDelete && (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  variant="danger"
                                  onClick={() => setHookToDelete(hook)}
                                >
                                  <TrashIcon />
                                  Delete Hook
                                </DropdownMenuItem>
                              </>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  ))}
              </TableBody>
            </Table>
          </div>
          {totalCount > 0 && (
            <Pagination
              count={totalCount}
              page={page}
              perPage={perPage}
              onChangePage={setPage}
              onChangePerPage={(newPerPage) => {
                setPerPage(newPerPage);
                setPage(1);
                setUserTablePreference("agentVaultHooksTable", PreferenceKey.PerPage, newPerPage);
              }}
            />
          )}
        </div>
      )}

      <HookSheet
        isOpen={Boolean(openHookId)}
        onOpenChange={(open) => {
          if (!open) setOpenHookId(null);
        }}
        hook={openHook}
        isLoading={isOpenHookPending}
        isReadOnly={!canEdit || !openHook}
      />

      <DeleteHookDialog
        hook={hookToDelete}
        onOpenChange={(isOpen) => {
          if (!isOpen) setHookToDelete(null);
        }}
      />
    </>
  );
};

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
};

export const ManageHooksDialog = ({ isOpen, onOpenChange }: Props) => (
  <Dialog open={isOpen} onOpenChange={onOpenChange}>
    <DialogContent className="max-w-4xl">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          Hooks
          <DocumentationLinkBadge href={AgentVaultDocsUrls.hooks} />
        </DialogTitle>
        <DialogDescription>
          A hook is a server of yours that allows or refuses requests before the proxy sends them.
          Add one to a service from its Hook step.
        </DialogDescription>
      </DialogHeader>
      <HooksTable />
    </DialogContent>
  </Dialog>
);
