import { useId, useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { HardDriveIcon, Trash2Icon, UserIcon, UserPlusIcon, UsersIcon } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Badge,
  Button,
  Combobox,
  ConfirmationAlertDialog,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DiscardChangesAlertDialog,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  IconButton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { apiRequest } from "@app/config/request";
import { useProject } from "@app/context";
import { useDiscardChangesGuard } from "@app/hooks";
import { FilterReturnedMachineIdentities } from "@app/hooks/api/groups/types";
import {
  actorPluralLabel,
  actorSingularLabel,
  grantDescription,
  grantTitle,
  RESOURCE_LABEL,
  ROLE_OPTIONS
} from "@app/hooks/api/pkiResourceAccess/gates";
import {
  useGrantPkiResourceAccess,
  useRevokePkiResourceAccess,
  useUpdatePkiResourceAccess
} from "@app/hooks/api/pkiResourceAccess/mutations";
import { useGetPkiResourceAccess } from "@app/hooks/api/pkiResourceAccess/queries";
import {
  PkiResourceMemberKind,
  PkiResourceRole,
  PkiResourceType,
  TPkiResourceAccessGrant
} from "@app/hooks/api/pkiResourceAccess/types";
import { useListProjectIdentityMemberships } from "@app/hooks/api/projectIdentityMembership";
import { useGetWorkspaceUsers, useListWorkspaceGroups } from "@app/hooks/api/projects/queries";
import { ProjectType } from "@app/hooks/api/projects/types";

type Props = {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  resourceType: PkiResourceType;
  resourceId: string;
  resourceName: string;
};

type Option = {
  value: string;
  label: string;
  description?: string;
};

type TGroupIdentity = { id: string; name: string };

const GROUP_IDENTITIES_PAGE_SIZE = 100;

const fetchGroupIdentities = async (groupId: string, offset = 0): Promise<TGroupIdentity[]> => {
  const { data } = await apiRequest.get<{
    machineIdentities: TGroupIdentity[];
    totalCount: number;
  }>(`/api/v1/groups/${groupId}/machine-identities`, {
    params: {
      offset,
      limit: GROUP_IDENTITIES_PAGE_SIZE,
      filter: FilterReturnedMachineIdentities.ASSIGNED_MACHINE_IDENTITIES
    }
  });
  const nextOffset = offset + data.machineIdentities.length;
  if (data.machineIdentities.length === 0 || nextOffset >= data.totalCount) {
    return data.machineIdentities;
  }
  return [...data.machineIdentities, ...(await fetchGroupIdentities(groupId, nextOffset))];
};

export const PkiResourceAccessModal = ({
  isOpen,
  onOpenChange,
  resourceType,
  resourceId,
  resourceName
}: Props) => {
  const memberPickerId = useId();
  const { currentProject } = useProject();
  const projectId = currentProject?.id ?? "";

  const [tab, setTab] = useState<PkiResourceMemberKind>(PkiResourceMemberKind.User);
  const [selectedCandidate, setSelectedCandidate] = useState<Option | null>(null);
  const [newRole, setNewRole] = useState<PkiResourceRole>(PkiResourceRole.Operator);
  const [removingGrant, setRemovingGrant] = useState<TPkiResourceAccessGrant | null>(null);

  const {
    data: summary,
    isPending: isSummaryPending,
    isError: isSummaryError
  } = useGetPkiResourceAccess({
    resourceType,
    resourceId,
    enabled: isOpen && Boolean(resourceId)
  });

  const grantMutation = useGrantPkiResourceAccess();
  const updateMutation = useUpdatePkiResourceAccess();
  const revokeMutation = useRevokePkiResourceAccess();

  const canManage = Boolean(summary?.callerCapabilities.canManageAccess);
  const adminCount = summary?.adminCount ?? 0;
  const grants = summary?.grants ?? [];
  const roleOptions = ROLE_OPTIONS[resourceType];

  const usersQuery = useGetWorkspaceUsers(projectId, true, undefined, {
    enabled: isOpen && canManage && Boolean(projectId)
  });
  const identitiesQuery = useListProjectIdentityMemberships(
    {
      projectId,
      projectType: ProjectType.CertificateManager,
      limit: 1000
    },
    {
      enabled: isOpen && canManage && Boolean(projectId) && tab === PkiResourceMemberKind.Identity
    }
  );
  const groupsQuery = useListWorkspaceGroups(projectId, ProjectType.CertificateManager, {
    enabled: isOpen && canManage && Boolean(projectId)
  });

  const projectGroups = groupsQuery.data ?? [];
  const groupIdentityQueries = useQueries({
    queries: projectGroups.map((gm) => ({
      queryKey: ["pki-resource-access-modal", "group-identities", gm.group.id],
      enabled: isOpen && canManage && tab === PkiResourceMemberKind.Identity,
      queryFn: () => fetchGroupIdentities(gm.group.id)
    }))
  });
  const groupIdentities = groupIdentityQueries.flatMap((q) => q.data ?? []);

  const existingActorIds = useMemo(
    () => new Set(grants.filter((g) => g.actorType === tab).map((g) => g.actorId)),
    [grants, tab]
  );

  const candidateOptions: Option[] = useMemo(() => {
    if (tab === PkiResourceMemberKind.User) {
      return (usersQuery.data ?? [])
        .filter(
          (u) =>
            u.user?.id && u.user.isOrgMembershipActive !== false && !existingActorIds.has(u.user.id)
        )
        .map((u) => {
          const fullName = [u.user.firstName, u.user.lastName].filter(Boolean).join(" ").trim();
          return {
            value: u.user.id,
            label: fullName || u.user.email || u.user.username || u.user.id,
            description: u.user.email || u.user.username
          };
        });
    }

    if (tab === PkiResourceMemberKind.Identity) {
      const byId = new Map<string, Option>();
      (identitiesQuery.data?.identityMemberships ?? []).forEach((im) => {
        if (im.identity?.id && !existingActorIds.has(im.identity.id)) {
          byId.set(im.identity.id, {
            value: im.identity.id,
            label: im.identity.name,
            description: "Machine identity"
          });
        }
      });
      groupIdentities.forEach((i) => {
        if (!existingActorIds.has(i.id) && !byId.has(i.id)) {
          byId.set(i.id, {
            value: i.id,
            label: i.name,
            description: "Machine identity"
          });
        }
      });
      return Array.from(byId.values());
    }

    return projectGroups
      .filter((gm) => gm.group?.id && !existingActorIds.has(gm.group.id))
      .map((gm) => ({
        value: gm.group.id,
        label: gm.group.name,
        description: gm.group.slug
      }));
  }, [
    tab,
    usersQuery.data,
    identitiesQuery.data,
    groupIdentities,
    projectGroups,
    existingActorIds
  ]);

  const tabGrants = useMemo(() => grants.filter((g) => g.actorType === tab), [grants, tab]);

  const counts = useMemo(
    () => ({
      [PkiResourceMemberKind.User]: grants.filter((g) => g.actorType === PkiResourceMemberKind.User)
        .length,
      [PkiResourceMemberKind.Identity]: grants.filter(
        (g) => g.actorType === PkiResourceMemberKind.Identity
      ).length,
      [PkiResourceMemberKind.Group]: grants.filter(
        (g) => g.actorType === PkiResourceMemberKind.Group
      ).length
    }),
    [grants]
  );

  const isCandidatesLoading =
    (tab === PkiResourceMemberKind.User && usersQuery.isPending) ||
    (tab === PkiResourceMemberKind.Identity &&
      (identitiesQuery.isPending || groupIdentityQueries.some((q) => q.isPending))) ||
    (tab === PkiResourceMemberKind.Group && groupsQuery.isPending);

  const isMutating =
    grantMutation.isPending || updateMutation.isPending || revokeMutation.isPending;

  const resetAddState = () => {
    setSelectedCandidate(null);
    setNewRole(PkiResourceRole.Operator);
  };

  const close = () => {
    resetAddState();
    setRemovingGrant(null);
    onOpenChange(false);
  };

  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty: selectedCandidate !== null, onDiscard: close });

  const handleOpenChange = (open: boolean) => {
    if (open) onOpenChange(true);
    else requestDiscard();
  };

  const handleTabChange = (nextTab: string) => {
    setTab(nextTab as PkiResourceMemberKind);
    setSelectedCandidate(null);
  };

  const handleAdd = () => {
    if (!selectedCandidate) return;
    grantMutation.mutate(
      {
        resourceType,
        resourceId,
        actorType: tab,
        actorId: selectedCandidate.value,
        role: newRole
      },
      {
        onSuccess: () => {
          createNotification({ type: "success", text: "Access granted" });
          resetAddState();
        }
      }
    );
  };

  const handleRoleChange = (grant: TPkiResourceAccessGrant, role: PkiResourceRole) => {
    if (role === grant.role) return;
    updateMutation.mutate(
      {
        resourceType,
        resourceId,
        membershipId: grant.id,
        role
      },
      {
        onSuccess: () => createNotification({ type: "success", text: "Role updated" })
      }
    );
  };

  const handleConfirmRemove = () => {
    if (!removingGrant) return;
    revokeMutation.mutate(
      {
        resourceType,
        resourceId,
        membershipId: removingGrant.id
      },
      {
        onSuccess: () => {
          createNotification({ type: "success", text: "Role removed" });
          setRemovingGrant(null);
        }
      }
    );
  };

  const resourceLabel = RESOURCE_LABEL[resourceType];

  return (
    <>
      <Dialog open={isOpen} onOpenChange={handleOpenChange}>
        <DialogContent className="max-w-2xl" isPending={isMutating}>
          <DialogHeader>
            <DialogTitle>{canManage ? "Manage access" : "Access"}</DialogTitle>
            <DialogDescription>
              {canManage
                ? `Manage Admin and Operator roles for ${resourceName}. All Certificate Manager members have Read access by default.`
                : `Members with Admin or Operator roles for ${resourceName}. All Certificate Manager members have Read access by default.`}
            </DialogDescription>
          </DialogHeader>

          <DialogBody className="space-y-4">
            <Tabs value={tab} onValueChange={handleTabChange}>
              <TabsList variant="project">
                <TabsTrigger value={PkiResourceMemberKind.User}>
                  <UserIcon />
                  Users ({counts[PkiResourceMemberKind.User]})
                </TabsTrigger>
                <TabsTrigger value={PkiResourceMemberKind.Identity}>
                  <HardDriveIcon />
                  Machine Identities ({counts[PkiResourceMemberKind.Identity]})
                </TabsTrigger>
                <TabsTrigger value={PkiResourceMemberKind.Group}>
                  <UsersIcon />
                  Groups ({counts[PkiResourceMemberKind.Group]})
                </TabsTrigger>
              </TabsList>
            </Tabs>

            {canManage && (
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <Combobox
                    id={memberPickerId}
                    aria-label={`Select ${actorSingularLabel(tab)}`}
                    isLoading={isCandidatesLoading}
                    options={candidateOptions}
                    value={selectedCandidate}
                    onValueChange={setSelectedCandidate}
                    getOptionValue={(option) => option.value}
                    getOptionLabel={(option) => option.label}
                    renderOption={(option) => (
                      <div className="flex flex-col">
                        <span>{option.label}</span>
                        {option.description && (
                          <span className="text-xs text-muted">{option.description}</span>
                        )}
                      </div>
                    )}
                    placeholder={`Select ${actorSingularLabel(tab)}…`}
                    emptyMessage={`No matching ${actorPluralLabel(tab)} found.`}
                  />
                </div>

                <Select
                  value={newRole}
                  disabled={grantMutation.isPending}
                  onValueChange={(value) => setNewRole(value as PkiResourceRole)}
                >
                  <SelectTrigger className="w-full sm:w-36" aria-label="Role">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {roleOptions.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value} description={opt.description}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                <Button
                  variant="project"
                  isDisabled={!selectedCandidate || grantMutation.isPending}
                  isPending={grantMutation.isPending}
                  onClick={handleAdd}
                >
                  <UserPlusIcon />
                  Add
                </Button>
              </div>
            )}

            {isSummaryPending && !summary && (
              <p className="py-4 text-sm text-muted">Loading access roles...</p>
            )}
            {isSummaryError && !summary && (
              <p className="py-4 text-sm text-danger">
                Could not load access roles. Close and try again.
              </p>
            )}
            {!isSummaryPending && !(isSummaryError && !summary) && tabGrants.length === 0 && (
              <Empty className="border">
                <EmptyHeader>
                  <EmptyTitle>{`No ${actorPluralLabel(tab)} assigned`}</EmptyTitle>
                  <EmptyDescription>
                    All Certificate Manager members still have Read access by default.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
            {!isSummaryPending && !(isSummaryError && !summary) && tabGrants.length > 0 && (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Member</TableHead>
                    <TableHead className="w-36">Role</TableHead>
                    {canManage && <TableHead className="w-10" />}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {tabGrants.map((grant) => {
                    const isSoleAdmin = grant.role === PkiResourceRole.Admin && adminCount <= 1;
                    const soleReason = isSoleAdmin
                      ? `At least one Admin must remain on this ${resourceLabel}.`
                      : undefined;
                    const description = grantDescription(grant);

                    return (
                      <TableRow key={grant.id}>
                        <TableCell isTruncatable>
                          <div className="truncate text-foreground">{grantTitle(grant)}</div>
                          {description && (
                            <div className="truncate text-xs text-muted">{description}</div>
                          )}
                        </TableCell>
                        <TableCell>
                          {canManage ? (
                            <Select
                              value={grant.role}
                              disabled={updateMutation.isPending}
                              onValueChange={(value) =>
                                handleRoleChange(grant, value as PkiResourceRole)
                              }
                            >
                              <SelectTrigger size="sm" className="w-32">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {roleOptions.map((opt) => (
                                  <SelectItem
                                    key={opt.value}
                                    value={opt.value}
                                    description={opt.description}
                                    disabled={isSoleAdmin && opt.value !== PkiResourceRole.Admin}
                                  >
                                    {opt.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          ) : (
                            <Badge
                              variant={grant.role === PkiResourceRole.Admin ? "info" : "neutral"}
                            >
                              {grant.role === PkiResourceRole.Admin ? "Admin" : "Operator"}
                            </Badge>
                          )}
                        </TableCell>
                        {canManage && (
                          <TableCell className="text-right">
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="inline-flex">
                                  <IconButton
                                    variant="ghost"
                                    size="xs"
                                    aria-label={`Remove ${grantTitle(grant)}`}
                                    isDisabled={isSoleAdmin || revokeMutation.isPending}
                                    onClick={() => setRemovingGrant(grant)}
                                  >
                                    <Trash2Icon className="text-danger" />
                                  </IconButton>
                                </span>
                              </TooltipTrigger>
                              <TooltipContent>{soleReason ?? "Remove role"}</TooltipContent>
                            </Tooltip>
                          </TableCell>
                        )}
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </DialogBody>

          <DialogFooter>
            <Button variant="outline" isDisabled={isMutating} onClick={requestDiscard}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmationAlertDialog
        isOpen={Boolean(removingGrant)}
        onOpenChange={(open) => {
          if (!open && !revokeMutation.isPending) setRemovingGrant(null);
        }}
        title={`Remove ${removingGrant ? grantTitle(removingGrant) : "member"}?`}
        description="If they have no role through a group, they fall back to Read access."
        confirmKey="confirm"
        confirmLabel="Remove"
        isPending={revokeMutation.isPending}
        onConfirm={handleConfirmRemove}
      />

      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard selected member?"
        description={`${selectedCandidate?.label ?? "The selected member"} hasn't been added yet. Closing now discards the selection.`}
      />
    </>
  );
};
