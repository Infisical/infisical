import { useMemo, useState } from "react";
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
import { Select } from "@infisical/cipher/ui/select";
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
  PkiResourceMemberKind,
  PkiResourceRole,
  PkiResourceType,
  type TPkiResourceAccessGrant,
  type TPkiResourceAccessSummary
} from "@app/hooks/api/pkiResourceAccess/types";
import {
  formatExpirationTime,
  formatExpiryFull
} from "@app/pages/secret-manager/OverviewPage/components/FolderAccessSheet/folder-access.utils";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";

const RESOURCE_LABEL: Record<PkiResourceType, string> = {
  [PkiResourceType.CertificateAuthority]: "certificate authority",
  [PkiResourceType.CertificatePolicy]: "certificate policy",
  [PkiResourceType.CertificateProfile]: "certificate profile"
};

const TIER_OPTIONS: Record<
  PkiResourceType,
  { value: PkiResourceRole; label: string; description: string }[]
> = {
  [PkiResourceType.CertificateAuthority]: [
    {
      value: PkiResourceRole.Edit,
      label: "Edit",
      description:
        "Edit CA settings and auto-renewal, renew CA certificate, regenerate CRL, sign intermediate CSRs, cross-sign, and select in profiles."
    },
    {
      value: PkiResourceRole.FullAccess,
      label: "Full access",
      description:
        "Everything in Edit, plus delete CA, toggle deletion protection, CA revocation, and Manage Access. Permanent only."
    }
  ],
  [PkiResourceType.CertificatePolicy]: [
    {
      value: PkiResourceRole.Edit,
      label: "Edit",
      description:
        "Edit policy rules, SAN, validity, and key constraints, and select this policy in profile pickers."
    },
    {
      value: PkiResourceRole.FullAccess,
      label: "Full access",
      description: "Everything in Edit, plus delete policy and Manage Access. Permanent only."
    }
  ],
  [PkiResourceType.CertificateProfile]: [
    {
      value: PkiResourceRole.Edit,
      label: "Edit",
      description: "Edit profile defaults, enrollment configuration, and rotate ACME EAB secrets."
    },
    {
      value: PkiResourceRole.FullAccess,
      label: "Full access",
      description: "Everything in Edit, plus delete profile and Manage Access. Permanent only."
    }
  ]
};

const DURATION_PRESETS = [
  { value: "permanent", label: "Permanent" },
  { value: "1h", label: "1 hour" },
  { value: "24h", label: "24 hours" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" }
];

const grantTitle = (grant: TPkiResourceAccessGrant): string => {
  if (!grant.details) return grant.actorId;
  if ("email" in grant.details) {
    return grant.details.name || grant.details.email || grant.details.username || grant.actorId;
  }
  return grant.details.name || grant.actorId;
};

const grantDescription = (grant: TPkiResourceAccessGrant): string | undefined => {
  if (!grant.details) return undefined;
  if ("email" in grant.details) return grant.details.email ?? grant.details.username ?? undefined;
  return grant.details.authMethod ? `Machine identity · ${grant.details.authMethod}` : "Machine identity";
};

export const unownedAdminReason = (
  resourceType: PkiResourceType,
  isImplicitAdmin?: boolean
): string =>
  isImplicitAdmin
    ? `Add yourself via Manage Access to change this ${RESOURCE_LABEL[resourceType]}.`
    : `You need Edit or Full Access on this ${RESOURCE_LABEL[resourceType]}.`;

export const fullAccessRequiredReason = (
  resourceType: PkiResourceType,
  isImplicitAdmin?: boolean
): string =>
  isImplicitAdmin
    ? `Add yourself with Full Access via Manage Access to perform this action on this ${RESOURCE_LABEL[resourceType]}.`
    : `You need Full Access on this ${RESOURCE_LABEL[resourceType]}.`;

const ManageResourceAccessSheet = ({
  open,
  onOpenChange,
  orgId,
  resourceType,
  resourceId,
  resourceName,
  summary
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgId: string;
  resourceType: PkiResourceType;
  resourceId: string;
  resourceName: string;
  summary: TPkiResourceAccessSummary;
}) => {
  const pkiAdapter = useV4Adapter("pkiPolicies");
  const accessAdapter = useV4Adapter("access");
  const grantMutation = pkiAdapter.useGrantResourceAccess();
  const updateMutation = pkiAdapter.useUpdateResourceAccess();
  const revokeMutation = pkiAdapter.useRevokeResourceAccess();

  const { data: orgUsers = [] } = accessAdapter.useOrgUsers(orgId, { enabled: open });
  const { data: orgIdentitiesData } = accessAdapter.useSearchOrgIdentities(
    { organizationId: orgId, limit: 200, offset: 0 },
    { enabled: open }
  );

  const [tab, setTab] = useState<PkiResourceMemberKind>(PkiResourceMemberKind.User);
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const [selectedActorId, setSelectedActorId] = useState("");
  const [newRole, setNewRole] = useState<PkiResourceRole>(PkiResourceRole.Edit);
  const [newDuration, setNewDuration] = useState("permanent");

  const canManage = summary.callerCapabilities.canManageAccess;
  const tierOptions = TIER_OPTIONS[resourceType];

  const existingActorIds = useMemo(
    () => new Set(summary.grants.filter((g) => g.actorType === tab).map((g) => g.actorId)),
    [summary.grants, tab]
  );

  const candidateOptions = useMemo(() => {
    if (tab === PkiResourceMemberKind.User) {
      return orgUsers
        .filter((u) => u.isActive && u.user?.id && !existingActorIds.has(u.user.id))
        .map((u) => {
          const fullName = [u.user.firstName, u.user.lastName].filter(Boolean).join(" ");
          return {
            value: u.user.id,
            label: fullName || u.user.email || u.user.username,
            description: u.user.email || u.user.username
          };
        });
    }
    const identities = orgIdentitiesData?.identityMemberships ?? [];
    return identities
      .filter((m) => m.identity?.id && !existingActorIds.has(m.identity.id))
      .map((m) => ({
        value: m.identity.id,
        label: m.identity.name,
        description: m.identity.authMethods?.join(", ") || "Machine identity"
      }));
  }, [tab, orgUsers, orgIdentitiesData, existingActorIds]);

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
    const isTemporary = newRole === PkiResourceRole.Edit && newDuration !== "permanent";
    try {
      await grantMutation.mutateAsync({
        resourceType,
        resourceId,
        actorType: tab,
        actorId: selectedActorId,
        role: newRole,
        isTemporary,
        ...(isTemporary ? { temporaryRange: newDuration } : {})
      });
      saved("Access granted");
      setSelectedActorId("");
      setNewRole(PkiResourceRole.Edit);
      setNewDuration("permanent");
      setAdding(false);
    } catch (error) {
      failed(error, "Could not grant access");
    }
  };

  const handleRoleChange = async (grant: TPkiResourceAccessGrant, role: PkiResourceRole) => {
    try {
      await updateMutation.mutateAsync({
        resourceType,
        resourceId,
        membershipId: grant.id,
        role,
        isTemporary: false
      });
      saved("Access updated");
    } catch (error) {
      failed(error, "Could not update access");
    }
  };

  const handleRevoke = async (grant: TPkiResourceAccessGrant) => {
    try {
      await revokeMutation.mutateAsync({
        resourceType,
        resourceId,
        membershipId: grant.id
      });
      saved("Reverted to implicit Read access");
    } catch (error) {
      failed(error, "Could not revert access");
    }
  };

  const userCount = summary.grants.filter((g) => g.actorType === PkiResourceMemberKind.User).length;
  const identityCount = summary.grants.filter(
    (g) => g.actorType === PkiResourceMemberKind.Identity
  ).length;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent size="md">
        <SheetHeader>
          <SheetTitle>Manage access</SheetTitle>
          <SheetDescription>
            {resourceName} · All Certificate Manager members have implicit Read access. Add Edit or
            Full Access overrides below.
          </SheetDescription>
        </SheetHeader>
        <SheetBody>
          <Stack gap={16}>
            <Inline justify="between" align="center" gap={8}>
              <Tabs
                value={tab}
                onValueChange={(next) => {
                  setTab(next as PkiResourceMemberKind);
                  setSelectedActorId("");
                }}
              >
                <TabsList>
                  <TabsTrigger value={PkiResourceMemberKind.User}>
                    Users ({userCount})
                  </TabsTrigger>
                  <TabsTrigger value={PkiResourceMemberKind.Identity}>
                    Machine identities ({identityCount})
                  </TabsTrigger>
                </TabsList>
              </Tabs>
              {canManage && !adding && (
                <Button variant="primary" size="sm" icon="plus" onClick={() => setAdding(true)}>
                  Grant access
                </Button>
              )}
            </Inline>

            {adding && canManage && (
              <Card variant="framed" title={`Grant ${tab === PkiResourceMemberKind.User ? "user" : "machine identity"} access`}>
                <Stack gap={16}>
                  <Field label={tab === PkiResourceMemberKind.User ? "User" : "Machine identity"}>
                    <Combobox
                      label={tab === PkiResourceMemberKind.User ? "User" : "Machine identity"}
                      placeholder={
                        tab === PkiResourceMemberKind.User
                          ? "Select a user..."
                          : "Select a machine identity..."
                      }
                      options={candidateOptions}
                      value={selectedActorId}
                      onChange={setSelectedActorId}
                    />
                  </Field>
                  <Field label="Access tier">
                    <RadioGroup
                      aria-label="Access tier"
                      value={newRole}
                      onValueChange={(next) => {
                        const role = next as PkiResourceRole;
                        setNewRole(role);
                        if (role === PkiResourceRole.FullAccess) setNewDuration("permanent");
                      }}
                    >
                      {tierOptions.map((option) => (
                        <RadioGroupCard
                          key={option.value}
                          value={option.value}
                          title={option.label}
                          description={option.description}
                        />
                      ))}
                    </RadioGroup>
                  </Field>
                  {newRole === PkiResourceRole.Edit && (
                    <Field
                      label="Duration"
                      description="Temporary access is supported for Edit. Full Access is permanent only."
                    >
                      <Select
                        aria-label="Duration"
                        value={newDuration}
                        options={DURATION_PRESETS}
                        onValueChange={(val) => val && setNewDuration(val)}
                      />
                    </Field>
                  )}
                  <Inline justify="end" gap={8}>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setAdding(false);
                        setSelectedActorId("");
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!selectedActorId || grantMutation.isPending}
                      onClick={handleGrant}
                    >
                      Save grant
                    </Button>
                  </Inline>
                </Stack>
              </Card>
            )}

            <Input
              aria-label="Search access overrides"
              placeholder={`Search ${tab === PkiResourceMemberKind.User ? "users" : "machine identities"}...`}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />

            {filteredGrants.length === 0 ? (
              <EmptyState
                size="sm"
                icon="users"
                title={
                  search.trim()
                    ? "No matching access overrides"
                    : `No ${tab === PkiResourceMemberKind.User ? "user" : "machine identity"} overrides`
                }
                description="All Certificate Manager members still have implicit Read access."
              />
            ) : (
              <List aria-label="Resource access overrides">
                {filteredGrants.map((grant) => {
                  const isSoleFullAccess =
                    grant.role === PkiResourceRole.FullAccess &&
                    !grant.isTemporary &&
                    summary.fullAccessCount <= 1;
                  const soleReason = isSoleFullAccess
                    ? `At least one permanent Full Access holder must remain on this ${RESOURCE_LABEL[resourceType]}.`
                    : undefined;
                  return (
                    <ListRow
                      key={grant.id}
                      value={grant.id}
                      label={grantTitle(grant)}
                      media={
                        <Icon
                          name={grant.actorType === PkiResourceMemberKind.User ? "user" : "bot"}
                        />
                      }
                      title={grantTitle(grant)}
                      description={grantDescription(grant)}
                      badge={
                        <Inline gap={4}>
                          <Badge
                            size="sm"
                            tone={grant.role === PkiResourceRole.FullAccess ? "info" : "neutral"}
                          >
                            {grant.role === PkiResourceRole.FullAccess ? "Full access" : "Edit"}
                          </Badge>
                          {grant.isTemporary && grant.temporaryAccessEndTime && (
                            <Badge
                              size="sm"
                              tone="warn"
                              title={formatExpiryFull(grant.temporaryAccessEndTime)}
                            >
                              {formatExpirationTime(grant.temporaryAccessEndTime)}
                            </Badge>
                          )}
                        </Inline>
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
                              {grant.role !== PkiResourceRole.Edit && (
                                <DropdownMenuItem
                                  disabledReason={soleReason}
                                  onSelect={() => handleRoleChange(grant, PkiResourceRole.Edit)}
                                >
                                  <Icon name="pencil" />
                                  Switch to Edit
                                </DropdownMenuItem>
                              )}
                              {grant.role !== PkiResourceRole.FullAccess && (
                                <DropdownMenuItem
                                  onSelect={() =>
                                    handleRoleChange(grant, PkiResourceRole.FullAccess)
                                  }
                                >
                                  <Icon name="shield" />
                                  Switch to Full access
                                </DropdownMenuItem>
                              )}
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                variant="destructive"
                                disabledReason={soleReason}
                                onSelect={() => handleRevoke(grant)}
                              >
                                <Icon name="rotate-ccw" />
                                Revert to Read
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
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
};

export const PkiResourceAccessCard = ({
  orgId,
  resourceType,
  resourceId,
  resourceName
}: {
  orgId: string;
  resourceType: PkiResourceType;
  resourceId: string;
  resourceName: string;
}) => {
  const { data: summary, isPending } = useV4Adapter("pkiPolicies").useResourceAccess({
    resourceType,
    resourceId
  });
  const [open, setOpen] = useState(false);

  if (isPending || !summary) return null;

  return (
    <>
      <Card
        variant="framed"
        title="Access"
        actions={
          <Button variant="outline" size="sm" icon="users" onClick={() => setOpen(true)}>
            Manage access
          </Button>
        }
      >
        <Stack gap={8}>
          <DataList
            variant="props"
            density="compact"
            items={[
              ["Full access", String(summary.fullAccessCount)],
              ["Edit overrides", String(summary.editCount)],
              ["Default", "Read (all members)"]
            ]}
          />
          {summary.callerCapabilities.isImplicitAdmin && (
            <SmallText muted>
              You are a Product Admin with Read access. Use Manage access to add yourself before
              making changes.
            </SmallText>
          )}
        </Stack>
      </Card>
      <ManageResourceAccessSheet
        open={open}
        onOpenChange={setOpen}
        orgId={orgId}
        resourceType={resourceType}
        resourceId={resourceId}
        resourceName={resourceName}
        summary={summary}
      />
    </>
  );
};
