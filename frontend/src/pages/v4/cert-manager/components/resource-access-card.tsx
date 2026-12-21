import { useId, useMemo, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  DiscardChangesAlertDialog
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList, List, ListRow } from "@infisical/cipher/ui/list";
import { RadioGroup, RadioGroupCard } from "@infisical/cipher/ui/radio-group";
import { Separator } from "@infisical/cipher/ui/separator";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@infisical/cipher/ui/tabs";
import { SmallText } from "@infisical/cipher/ui/text";

import {
  actorFieldLabel,
  actorPluralLabel,
  actorSingularLabel,
  grantDescription,
  GROUP_IDENTITIES_PARTIAL_WARNING,
  GROUP_USERS_PARTIAL_WARNING,
  grantTitle,
  INACTIVE_ADMIN_NOTE,
  memberPickerCopy,
  type PkiAccessTarget,
  pkiAdminPath,
  pkiCallerAccessFromCaps,
  RESOURCE_LABEL,
  roleOptionsFor,
  soleAdminLockReason
} from "@app/hooks/api/pkiResourceAccess/gates";
import {
  isGroupGrantRefused,
  isPrincipalGrantRefused,
  resolveUserCandidates
} from "@app/hooks/api/pkiResourceAccess/grantEligibility";
import {
  pickerOptions,
  type PickerListState,
  pickerWarning,
  resolvePickerList
} from "@app/hooks/api/pkiResourceAccess/pickerList";
import {
  PkiResourceMemberKind,
  PkiResourceRole,
  PkiResourceType,
  type TPkiResourceAccessGrant,
  type TPkiResourceAccessSummary
} from "@app/hooks/api/pkiResourceAccess/types";
import { ProjectType } from "@app/hooks/api/projects/types";

import { errorMessage, failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { useCertManagerProjectId } from "./certificate";

const actorIconName = (actorType: PkiResourceMemberKind) => {
  if (actorType === PkiResourceMemberKind.User) return "user" as const;
  if (actorType === PkiResourceMemberKind.Identity) return "machine" as const;
  return "users" as const;
};

type CandidateOption = { value: string; label: string; description: string };

type ResourceAccessProps = PkiAccessTarget & {
  orgId: string;
  resourceId: string;
  resourceName: string;
};

const ManageResourceAccessSheet = (
  props: ResourceAccessProps & {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    summary: TPkiResourceAccessSummary;
  }
) => {
  const { open, onOpenChange, orgId, resourceType, resourceId, resourceName, summary } = props;
  const pkiAdapter = useV4Adapter("pkiPolicies");
  const accessAdapter = useV4Adapter("access");
  const applicationsAdapter = useV4Adapter("pkiApplications");
  const grantMutation = pkiAdapter.useGrantResourceAccess();
  const updateMutation = pkiAdapter.useUpdateResourceAccess();
  const revokeMutation = pkiAdapter.useRevokeResourceAccess();
  const isMutating =
    grantMutation.isPending || updateMutation.isPending || revokeMutation.isPending;

  const tabsId = useId();
  const [tab, setTab] = useState<PkiResourceMemberKind>(PkiResourceMemberKind.User);
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const [selectedActorId, setSelectedActorId] = useState("");
  const [newRole, setNewRole] = useState<PkiResourceRole>(PkiResourceRole.Operator);
  const [removingGrant, setRemovingGrant] = useState<TPkiResourceAccessGrant>();

  const { projectId } = useCertManagerProjectId(orgId);
  const usersQuery = accessAdapter.useProjectUsers(projectId ?? "", true, undefined, {
    enabled: open && Boolean(projectId)
  });
  const identityTabOpen = open && Boolean(projectId) && tab === PkiResourceMemberKind.Identity;
  const { identities: identityCandidates, identityGroupMembers } =
    applicationsAdapter.useMemberCandidates(projectId ?? "", identityTabOpen);
  const directIdentitiesQuery = accessAdapter.useProjectIdentities(
    { projectId: projectId ?? "", projectType: ProjectType.CertificateManager, limit: 1000 },
    { enabled: identityTabOpen }
  );
  const groupsQuery = accessAdapter.useProjectGroups(
    projectId ?? "",
    ProjectType.CertificateManager,
    { enabled: open && Boolean(projectId) }
  );
  const groupUserIds = pkiAdapter.useGroupUserIds(
    (groupsQuery.data ?? []).map((g) => g.group.id),
    open && tab === PkiResourceMemberKind.User
  );

  const canManage = summary.callerCapabilities.canManageAccess;
  const roleOptions = roleOptionsFor(props);

  const existingActorIds = useMemo(
    () => new Set(summary.grants.filter((g) => g.actorType === tab).map((g) => g.actorId)),
    [summary.grants, tab]
  );

  const candidateState: PickerListState<CandidateOption> = useMemo(() => {
    const now = new Date();
    const groups = groupsQuery.data;
    const usable = (all: (CandidateOption & { refused: boolean })[]) => ({
      all,
      usable: all
        .filter((option) => !option.refused && !existingActorIds.has(option.value))
        .map(({ value, label, description }) => ({ value, label, description }))
    });
    if (tab === PkiResourceMemberKind.User) {
      return resolveUserCandidates({
        users: usersQuery,
        groups: groupsQuery,
        groupUserIds,
        existingIds: existingActorIds,
        warning: GROUP_USERS_PARTIAL_WARNING,
        now
      });
    }
    if (tab === PkiResourceMemberKind.Identity) {
      return resolvePickerList(
        [identityCandidates, directIdentitiesQuery],
        () => {
          const directRoles = new Map(
            (directIdentitiesQuery.data?.identityMemberships ?? []).map((m) => [
              m.identity.id,
              m.roles
            ])
          );
          // useMemberCandidates lists each group's identities in the order of the project groups query.
          const groupIdentityLists = identityGroupMembers.slice(1);
          const groupsWithMembers = groups?.map((g, i) => {
            const members = groupIdentityLists[i]?.data;
            return {
              roles: g.roles,
              memberIds: Array.isArray(members)
                ? new Set(members.map((identity: { id: string }) => identity.id))
                : undefined
            };
          });
          return usable(
            (identityCandidates.data ?? [])
              .filter((candidate) => candidate.value)
              .map((candidate) => ({
                value: candidate.value,
                label: candidate.label,
                description: "Machine identity",
                refused: isPrincipalGrantRefused(
                  candidate.value,
                  { ownRoles: directRoles.get(candidate.value) ?? [], groups: groupsWithMembers },
                  now
                )
              }))
          );
        },
        { partial: { sources: identityGroupMembers, warning: GROUP_IDENTITIES_PARTIAL_WARNING } }
      );
    }
    return resolvePickerList([groupsQuery], () =>
      usable(
        (groups ?? [])
          .filter((g) => g.group?.id)
          .map((g) => ({
            value: g.group.id,
            label: g.group.name,
            description: g.group.slug,
            refused: isGroupGrantRefused(g, now)
          }))
      )
    );
  }, [
    tab,
    usersQuery,
    identityCandidates,
    directIdentitiesQuery,
    identityGroupMembers,
    groupsQuery,
    groupUserIds,
    existingActorIds
  ]);
  const candidateMessages = memberPickerCopy(tab);
  const offeredIds = pickerOptions(candidateState).map((option) => option.value);
  if (
    selectedActorId &&
    candidateState.kind !== "loading" &&
    !offeredIds.includes(selectedActorId)
  ) {
    setSelectedActorId("");
  }

  const filteredGrants = useMemo(() => {
    const q = search.trim().toLowerCase();
    return summary.grants.filter((g) => {
      if (g.actorType !== tab) return false;
      if (!q) return true;
      const title = grantTitle(g).toLowerCase();
      const desc = (grantDescription(g) ?? "").toLowerCase();
      return title.includes(q) || desc.includes(q);
    });
  }, [summary.grants, tab, search]);

  const handleGrant = async () => {
    if (!selectedActorId) return;
    try {
      await grantMutation.mutateAsync({
        resourceType,
        resourceId,
        actorType: tab,
        actorId: selectedActorId,
        role: newRole
      });
      saved("Access granted");
      setSelectedActorId("");
      setNewRole(PkiResourceRole.Operator);
      setAdding(false);
    } catch (error) {
      failed("Could not grant access", error);
    }
  };

  const handleRoleChange = async (grant: TPkiResourceAccessGrant, role: PkiResourceRole) => {
    try {
      await updateMutation.mutateAsync({
        resourceType,
        resourceId,
        membershipId: grant.id,
        role
      });
      saved("Role updated");
    } catch (error) {
      failed("Could not update role", error);
    }
  };

  const confirmRemove = async () => {
    if (!removingGrant) return;
    try {
      await revokeMutation.mutateAsync({
        resourceType,
        resourceId,
        membershipId: removingGrant.id
      });
      saved("Removed role");
      setRemovingGrant(undefined);
    } catch (error) {
      failed("Could not remove role", error);
    }
  };

  const userCount = summary.grants.filter((g) => g.actorType === PkiResourceMemberKind.User).length;
  const identityCount = summary.grants.filter(
    (g) => g.actorType === PkiResourceMemberKind.Identity
  ).length;
  const groupCount = summary.grants.filter(
    (g) => g.actorType === PkiResourceMemberKind.Group
  ).length;

  const resetAndClose = () => {
    setAdding(false);
    setSelectedActorId("");
    setSearch("");
    setNewRole(PkiResourceRole.Operator);
    onOpenChange(false);
  };

  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: adding && Boolean(selectedActorId),
    onDiscard: resetAndClose
  });

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (isMutating) return;
      requestDiscard();
      return;
    }
    onOpenChange(nextOpen);
  };

  return (
    <>
      <Sheet open={open} onOpenChange={handleOpenChange}>
        <SheetContent size="md" pending={isMutating}>
          <SheetHeader
            actions={
              canManage &&
              !adding && (
                <Button variant="primary" size="sm" icon="plus" onClick={() => setAdding(true)}>
                  Add member
                </Button>
              )
            }
            tabs={
              <Tabs
                value={tab}
                onValueChange={(next) => {
                  setTab(next as PkiResourceMemberKind);
                  setSelectedActorId("");
                }}
              >
                <TabsList aria-label="Member type">
                  <TabsTrigger
                    value={PkiResourceMemberKind.User}
                    id={`${tabsId}-${PkiResourceMemberKind.User}`}
                    aria-controls={`${tabsId}-panel`}
                  >
                    Users ({userCount})
                  </TabsTrigger>
                  <TabsTrigger
                    value={PkiResourceMemberKind.Identity}
                    id={`${tabsId}-${PkiResourceMemberKind.Identity}`}
                    aria-controls={`${tabsId}-panel`}
                  >
                    Identities ({identityCount})
                  </TabsTrigger>
                  <TabsTrigger
                    value={PkiResourceMemberKind.Group}
                    id={`${tabsId}-${PkiResourceMemberKind.Group}`}
                    aria-controls={`${tabsId}-panel`}
                  >
                    Groups ({groupCount})
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            }
          >
            <SheetTitle>{canManage ? "Manage access" : "Access"}</SheetTitle>
            <SheetDescription>
              {canManage
                ? `Manage roles for ${resourceName}. All Certificate Manager members have Read access by default.`
                : `Members with Admin or Operator roles for ${resourceName}. All Certificate Manager members have Read access by default.`}
            </SheetDescription>
          </SheetHeader>
          <SheetBody role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${tab}`}>
            <Stack gap={16}>
              {adding && canManage && (
                <Card variant="framed" title={`Add ${actorSingularLabel(tab)}`}>
                  <Stack gap={16}>
                    <Field
                      label={actorFieldLabel(tab)}
                      description={pickerWarning(candidateState)}
                      error={
                        candidateState.kind === "load-failed"
                          ? candidateMessages[candidateState.kind]
                          : undefined
                      }
                    >
                      <Combobox
                        label={actorSingularLabel(tab)}
                        placeholder={`Select a ${actorSingularLabel(tab)}...`}
                        loading={candidateState.kind === "loading"}
                        invalid={candidateState.kind === "load-failed"}
                        emptyText={candidateMessages[candidateState.kind]}
                        options={pickerOptions(candidateState)}
                        value={selectedActorId}
                        onChange={setSelectedActorId}
                      />
                    </Field>
                    <Field label="Role">
                      <RadioGroup
                        aria-label="Role"
                        value={newRole}
                        onValueChange={(next) => setNewRole(next as PkiResourceRole)}
                      >
                        {roleOptions.map((option) => (
                          <RadioGroupCard
                            key={option.value}
                            value={option.value}
                            title={option.label}
                            description={option.description}
                          />
                        ))}
                      </RadioGroup>
                    </Field>
                    <Inline justify="end" gap={8}>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setAdding(false);
                          setSelectedActorId("");
                          setNewRole(PkiResourceRole.Operator);
                        }}
                      >
                        Cancel
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        loading={grantMutation.isPending}
                        disabledReason={
                          !selectedActorId
                            ? `Select a ${actorSingularLabel(tab)} first.`
                            : undefined
                        }
                        onClick={handleGrant}
                      >
                        Save
                      </Button>
                    </Inline>
                  </Stack>
                </Card>
              )}

              <Input
                aria-label="Search members"
                placeholder={`Search ${actorPluralLabel(tab)}...`}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />

              {filteredGrants.length === 0 ? (
                <EmptyState
                  size="sm"
                  icon="users"
                  title={
                    search.trim()
                      ? `No matching ${actorPluralLabel(tab)}`
                      : `No ${actorPluralLabel(tab)} assigned`
                  }
                  description="All Certificate Manager members still have Read access by default."
                />
              ) : (
                <List label="Resource access members">
                  {filteredGrants.map((grant) => {
                    const soleReason = soleAdminLockReason({
                      grant,
                      adminCount: summary.adminCount,
                      resourceType
                    });
                    const isInactiveAdmin =
                      grant.role === PkiResourceRole.Admin && !grant.countsAsAdmin;
                    const description = grantDescription(grant);
                    return (
                      <ListRow
                        key={grant.id}
                        value={grant.id}
                        label={grantTitle(grant)}
                        media={<Icon name={actorIconName(grant.actorType)} />}
                        title={grantTitle(grant)}
                        description={
                          isInactiveAdmin ? (
                            <Stack gap={2}>
                              {description && <span>{description}</span>}
                              <span>{INACTIVE_ADMIN_NOTE}</span>
                            </Stack>
                          ) : (
                            description
                          )
                        }
                        badge={
                          <Badge
                            size="sm"
                            tone={grant.role === PkiResourceRole.Admin ? "info" : "outline"}
                          >
                            {grant.role === PkiResourceRole.Admin ? "Admin" : "Operator"}
                          </Badge>
                        }
                        actions={
                          canManage ? (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon-row" icon="more" iconOnly>
                                  {`Manage access for ${grantTitle(grant)}`}
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                {grant.role !== PkiResourceRole.Operator && (
                                  <DropdownMenuItem
                                    disabledReason={soleReason}
                                    onSelect={() =>
                                      handleRoleChange(grant, PkiResourceRole.Operator)
                                    }
                                  >
                                    <Icon name="pencil" />
                                    Switch to Operator
                                  </DropdownMenuItem>
                                )}
                                {grant.role !== PkiResourceRole.Admin && (
                                  <DropdownMenuItem
                                    onSelect={() => handleRoleChange(grant, PkiResourceRole.Admin)}
                                  >
                                    <Icon name="shield" />
                                    Switch to Admin
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  variant="destructive"
                                  disabledReason={soleReason}
                                  onSelect={() => setRemovingGrant(grant)}
                                >
                                  <Icon name="trash" />
                                  Remove
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          ) : undefined
                        }
                      />
                    );
                  })}
                </List>
              )}
            </Stack>
          </SheetBody>
          <SheetFooter>
            <Separator />
            <Button
              variant="outline"
              disabledReason={isMutating ? "Wait for the save to finish" : undefined}
              onClick={requestDiscard}
            >
              Close
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        description="Your unsaved member selection will be lost."
      />
      <AlertDialog
        open={Boolean(removingGrant)}
        onOpenChange={(nextOpen) =>
          !nextOpen && !revokeMutation.isPending && setRemovingGrant(undefined)
        }
      >
        <AlertDialogContent tone="danger" pending={revokeMutation.isPending}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {`Remove ${removingGrant ? grantTitle(removingGrant) : "member"}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {`They will lose their ${removingGrant?.role === PkiResourceRole.Admin ? "Admin" : "Operator"} role on this ${RESOURCE_LABEL[resourceType]}. If they have no role through a group, they fall back to Read access.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={revokeMutation.isPending}
              onClick={(event) => {
                event.preventDefault();
                confirmRemove();
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

export const PkiResourceRoleCell = ({
  resourceType,
  resourceId,
  role,
  isProjectAdmin,
  isLoading,
  isError
}: {
  resourceType: PkiResourceType;
  resourceId: string;
  role?: "admin" | "operator";
  isProjectAdmin: boolean;
  isLoading?: boolean;
  isError?: boolean;
}) => {
  const { user } = useV4Session();
  const grantMutation = useV4Adapter("pkiPolicies").useGrantResourceAccess();

  if (isLoading || isError) {
    return (
      <SmallText muted aria-label={isLoading ? "Loading access" : "Access unavailable"}>
        —
      </SmallText>
    );
  }
  if (role === "admin") {
    return (
      <Badge tone="info" icon="check">
        Admin
      </Badge>
    );
  }
  if (role === "operator") {
    return <Badge tone="outline">Operator</Badge>;
  }
  if (pkiAdminPath({ role, isProjectAdmin }) === "get-admin-access" && user?.id) {
    return (
      <Button
        variant="outline"
        size="xs"
        loading={grantMutation.isPending}
        onClick={async (event) => {
          event.stopPropagation();
          try {
            await grantMutation.mutateAsync({
              resourceType,
              resourceId,
              actorType: PkiResourceMemberKind.User,
              actorId: user.id,
              role: PkiResourceRole.Admin
            });
            saved("Admin access granted");
          } catch (error) {
            failed("Could not grant admin access", error);
          }
        }}
      >
        Get admin access
      </Button>
    );
  }
  return <Badge tone="soft">Read</Badge>;
};

export const PkiResourceAccessSheetModal = (
  props: ResourceAccessProps & { open: boolean; onOpenChange: (open: boolean) => void }
) => {
  const { open, onOpenChange, resourceType, resourceId, resourceName } = props;
  const {
    data: summary,
    isPending,
    error
  } = useV4Adapter("pkiPolicies").useResourceAccess({
    resourceType,
    resourceId,
    enabled: open && Boolean(resourceId)
  });

  if (!summary) {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent size="md">
          <SheetHeader>
            <SheetTitle>Manage access</SheetTitle>
            <SheetDescription>{`Manage roles for ${resourceName}.`}</SheetDescription>
          </SheetHeader>
          <SheetBody>
            {isPending ? (
              <SmallText muted>Loading access roles...</SmallText>
            ) : (
              <EmptyState
                size="sm"
                icon="users"
                title="Could not load access roles"
                description={errorMessage(error) ?? "Try again in a moment."}
              />
            )}
          </SheetBody>
          <SheetFooter>
            <Separator />
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    );
  }

  return <ManageResourceAccessSheet {...props} summary={summary} />;
};

export const PkiResourceAccessCard = (props: ResourceAccessProps) => {
  const { resourceType, resourceId } = props;
  const { user } = useV4Session();
  const pkiAdapter = useV4Adapter("pkiPolicies");
  const {
    data: summary,
    isPending,
    error: accessError
  } = pkiAdapter.useResourceAccess({
    resourceType,
    resourceId
  });
  const grantMutation = pkiAdapter.useGrantResourceAccess();
  const [open, setOpen] = useState(false);

  if (accessError && !summary) {
    const loadError = errorMessage(accessError);
    return (
      <Card variant="framed" title="Access">
        <Stack gap={4}>
          <SmallText muted>Could not load access roles.</SmallText>
          {loadError && <SmallText muted>{loadError}</SmallText>}
        </Stack>
      </Card>
    );
  }
  if (isPending || !summary) return null;

  const handleAddMyselfAsAdmin = async () => {
    if (!user?.id) return;
    try {
      await grantMutation.mutateAsync({
        resourceType,
        resourceId,
        actorType: PkiResourceMemberKind.User,
        actorId: user.id,
        role: PkiResourceRole.Admin
      });
      saved("Admin access granted");
    } catch (error) {
      failed("Could not grant admin access", error);
    }
  };

  const canManage = summary.callerCapabilities.canManageAccess;
  let roleBadge = <Badge tone="soft">Read</Badge>;
  if (summary.callerCapabilities.canDelete) {
    roleBadge = <Badge tone="accent">Admin</Badge>;
  } else if (summary.callerCapabilities.canEdit) {
    roleBadge = <Badge tone="outline">Operator</Badge>;
  }
  const membersSummary = summary.grants.length === 0 ? "None" : `${summary.grants.length} assigned`;

  return (
    <>
      <Card
        variant="framed"
        title="Access"
        action={
          <Button variant="outline" size="sm" icon="users" onClick={() => setOpen(true)}>
            {canManage ? "Manage access" : "View access"}
          </Button>
        }
      >
        <Stack gap={12}>
          <DataList
            variant="props"
            density="compact"
            items={[
              ["Your access", roleBadge],
              ["Members", membersSummary]
            ]}
          />
          {pkiAdminPath(pkiCallerAccessFromCaps(summary.callerCapabilities)) ===
            "get-admin-access" &&
            user?.id && (
              <Inline>
                <Button
                  variant="outline"
                  size="sm"
                  icon="shield"
                  loading={grantMutation.isPending}
                  onClick={handleAddMyselfAsAdmin}
                >
                  Get admin access
                </Button>
              </Inline>
            )}
        </Stack>
      </Card>
      <ManageResourceAccessSheet {...props} open={open} onOpenChange={setOpen} summary={summary} />
    </>
  );
};
