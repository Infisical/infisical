import { useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import {
  DataTable,
  type DataTableColumn,
  type DataTableRowActions
} from "@infisical/cipher/ui/data-table";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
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
import { DetailLayout, Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { Loader } from "@infisical/cipher/ui/loader";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { RowButton } from "@infisical/cipher/ui/row-link";
import { Switch } from "@infisical/cipher/ui/switch";
import { useParams } from "@tanstack/react-router";

import {
  OrgPermissionIdentityActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import { AlertResourceType } from "@app/hooks/api/alerts/types";
import { IdentityAuthMethod } from "@app/hooks/api/identities/enums";
import type { IdentityMembershipOrg } from "@app/hooks/api/identities/types";
import { OrgAccessControlTabSections } from "@app/types/org";

import { copyText } from "../../clipboard";
import { ProviderLabel } from "../../components/provider-label";
import { ResourceAlertAction } from "../../components/resource-alerts";
import { RoleSelect } from "../../components/role-select";
import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { TruncatedValue } from "../../networking/truncated-value";
import { useOrgPageScope } from "../../shell/page-scope";
import { UniversalAuthClientId } from "../identity-auth/credentials";
import { DisabledIdentityBadge, SetIdentityDisabledDialog } from "../identity-disable";
import { accessLinks } from "../links";
import { useGo } from "../navigation";
import { useOrgId, useOrgPermission } from "../permissions";
import { DELETE_PROTECTED } from "../project/identity-common";
import { formatDateTime, orgRoleName, orgRoleSlug } from "../roles";
import { failed, saved, toast } from "../toast";
import { AccessRestricted, EditDetailsButton, RESTRICTED, orgPermission } from "../ui";
import {
  AUTH_METHOD_ORDER,
  type AuthIdentity,
  AuthMethodFormSheet,
  AuthMethodViewSheet,
  authMethodName,
  LockBadge,
  RemoveAuthMethodDialog,
  sortedMethods
} from "./auth-methods";
import { useCustomRoleGate } from "./custom-role-gate";
import { Dash, MetadataBadges } from "./detail-parts";
import { DeleteIdentityLabel, lastUsedLabel, RemoveIdentityDialog } from "./identities";
import { type MetadataEntry, MetadataEditor, metadataErrors } from "./metadata-editor";
import { ProjectMembershipsSection } from "./project-memberships";

import css from "./org.module.css";

const EditIdentityDialog = ({
  membership,
  open,
  onOpenChange
}: {
  membership: IdentityMembershipOrg;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) => {
  const access = useV4Adapter("access");
  const orgId = useOrgId();
  const { data: roles = [] } = access.useOrgRoles(orgId);
  const updateIdentity = access.useUpdateOrgIdentity();
  const rbacGate = useCustomRoleGate("organization.org-identity");
  const { identity } = membership;
  const initialRole = orgRoleSlug(roles, {
    role: membership.role,
    roleId: membership.customRole?.id
  });
  const [name, setName] = useState(identity.name);
  const [role, setRole] = useState(initialRole);
  const [protectedFlag, setProtected] = useState(identity.hasDeleteProtection);
  const [metadata, setMetadata] = useState<MetadataEntry[]>(() =>
    membership.metadata.map(({ key, value }) => ({ key, value }))
  );
  const [errors, setErrors] = useState<{
    name?: string;
    metadata?: { key?: string; value?: string }[];
  }>({});
  const [pending, setPending] = useState(false);

  const submit = async () => {
    const metaErrors = metadataErrors(metadata);
    const next = { name: name.trim() ? undefined : "Required", metadata: metaErrors };
    setErrors(next);
    if (next.name || metaErrors.some((entry) => entry.key || entry.value)) return;
    if (role !== initialRole && rbacGate.blocked(role)) return;
    setPending(true);
    try {
      await updateIdentity.mutateAsync({
        identityId: identity.id,
        organizationId: orgId,
        name: name.trim(),
        role,
        hasDeleteProtection: protectedFlag,
        metadata: metadata.map((entry) => ({ key: entry.key.trim(), value: entry.value.trim() }))
      });
      saved("Successfully updated machine identity");
      onOpenChange(false);
    } catch (error) {
      failed("Failed to update machine identity", error);
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent pending={pending}>
          <DialogHeader>
            <DialogTitle>Update machine identity</DialogTitle>
          </DialogHeader>
          <form
            id="update-org-identity"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <Stack gap={16}>
              <Field label="Name" error={errors.name}>
                <Input
                  autoComplete="off"
                  placeholder="Machine 1"
                  value={name}
                  invalid={Boolean(errors.name)}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              <Field label="Update role">
                <RoleSelect label="Update role" value={role} roles={roles} onChange={setRole} />
              </Field>
              <Switch
                layout="row"
                label="Delete protection"
                checked={protectedFlag}
                onChange={setProtected}
              />
              <MetadataEditor
                boxed
                addLabel="Add entry"
                entries={metadata}
                errors={errors.metadata}
                onChange={setMetadata}
              />
            </Stack>
          </form>
          <DialogFooter>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form="update-org-identity" loading={pending}>
              Update
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {rbacGate.upgradeGate}
    </>
  );
};

const backHref = (orgId: string) => accessLinks.org(orgId, OrgAccessControlTabSections.Identities);

const IdentityHeaderActions = ({
  identity,
  owned,
  showAlerts,
  canEdit,
  canDelete,
  onSetDisabled,
  onDelete
}: {
  identity: { id: string; hasDeleteProtection: boolean; isDisabled: boolean };
  owned: boolean;
  showAlerts: boolean;
  canEdit: boolean;
  canDelete: boolean;
  // Absent when this organization does not own the identity: only its owner can disable or enable it.
  onSetDisabled?: () => void;
  onDelete: () => void;
}) => (
  <Inline gap={8} wrap={false}>
    {showAlerts && (
      <ResourceAlertAction
        resourceType={AlertResourceType.IdentityAuthentication}
        resourceId={identity.id}
        canEdit={canEdit}
      />
    )}
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" iconRight="more">
          Options
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem
          onSelect={async () => {
            if (await copyText(identity.id))
              toast({ tone: "neutral", title: "Machine ID copied to clipboard" });
          }}
        >
          <Icon name="copy" />
          Copy machine ID
        </DropdownMenuItem>
        {onSetDisabled && (
          <DropdownMenuItem
            disabledReason={canEdit ? undefined : RESTRICTED}
            onSelect={onSetDisabled}
          >
            <Icon name={identity.isDisabled ? "check" : "pause"} />
            {identity.isDisabled ? "Enable machine identity" : "Disable machine identity"}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabledReason={
            (!canDelete && RESTRICTED) ||
            (owned && identity.hasDeleteProtection ? DELETE_PROTECTED : undefined)
          }
          onSelect={onDelete}
        >
          <Icon name="trash" />
          <DeleteIdentityLabel owned={owned} deleteProtected={identity.hasDeleteProtection} />
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </Inline>
);

export const OrgIdentityDetail = () => {
  const scope = useOrgPageScope();
  const { identityId } = useParams({ from: "/organizations/$orgId/identities/$identityId" });
  const access = useV4Adapter("access");
  const orgId = useOrgId();
  const go = useGo();
  const { permission, isPending: permissionPending } = useOrgPermission();
  const { data: membership, isPending } = access.useOrgIdentity(identityId);
  const { data: roles } = access.useOrgRoles(orgId);
  const isSubOrg = useV4Session().organization.isSubOrganization;
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [settingDisabled, setSettingDisabled] = useState(false);
  const setIdentityDisabled = access.useSetOrgIdentityDisabled();
  const [authForm, setAuthForm] = useState<{ method?: IdentityAuthMethod }>();
  const [authView, setAuthView] = useState<IdentityAuthMethod>();
  const [removingAuth, setRemovingAuth] = useState<IdentityAuthMethod>();
  const can = (action: OrgPermissionIdentityActions) =>
    permission.can(action, OrgPermissionSubjects.Identity);

  if (permissionPending || isPending)
    return <Loader size="page" label="Loading machine identity" />;
  if (!can(OrgPermissionIdentityActions.Read))
    return (
      <AccessRestricted
        missing={[orgPermission(OrgPermissionIdentityActions.Read, OrgPermissionSubjects.Identity)]}
      />
    );
  if (!membership)
    return (
      <EmptyState
        icon="machine"
        title="Machine identity not found"
        actions={
          <Button variant="outline" asChild>
            <a href={backHref(orgId)}>Back to machine identities</a>
          </Button>
        }
      />
    );

  const { identity } = membership;
  const authIdentity: AuthIdentity = {
    id: identity.id,
    name: identity.name,
    authMethods: identity.authMethods,
    activeLockoutAuthMethods: identity.activeLockoutAuthMethods
  };
  const methods = sortedMethods(identity.authMethods);
  const locked = identity.activeLockoutAuthMethods ?? [];
  const canEdit = can(OrgPermissionIdentityActions.Edit);
  const canEditAuth = can(OrgPermissionIdentityActions.EditAuth);
  const canDelete = can(OrgPermissionIdentityActions.Delete);
  const canRevokeAuth = can(OrgPermissionIdentityActions.RevokeAuth);
  const isOwnIdentity = identity.orgId === orgId;
  const allConfigured = AUTH_METHOD_ORDER.every((method) => methods.includes(method));
  const roleRef = { role: membership.role, roleId: membership.customRole?.id };

  const addAuthButton = (
    <Button
      variant="accent"
      icon="plus"
      disabledReason={canEditAuth ? undefined : RESTRICTED}
      onClick={() => setAuthForm({})}
    >
      Add auth method
    </Button>
  );

  const authColumns: DataTableColumn<IdentityAuthMethod>[] = [
    {
      id: "method",
      header: "Auth method",
      render: (method) => (
        <Inline gap={8} wrap={false}>
          <RowButton onClick={() => setAuthView(method)}>
            <ProviderLabel kind="identity-auth" value={method} />
          </RowButton>
          {locked.includes(method) && <LockBadge label="Auth method has active lockouts" />}
        </Inline>
      )
    },
    {
      id: "clientId",
      header: "Client ID",
      grow: true,
      render: (method) =>
        method === IdentityAuthMethod.UNIVERSAL_AUTH ? (
          <UniversalAuthClientId identityId={identity.id} />
        ) : (
          <Dash />
        )
    },
    {
      id: "lastUsed",
      header: "Last used",
      render: (method) =>
        membership.lastLoginAuthMethod === method && membership.lastLoginTime ? (
          <span>{lastUsedLabel(membership.lastLoginTime)}</span>
        ) : (
          <Dash />
        )
    }
  ];

  const authActions: DataTableRowActions<IdentityAuthMethod> = {
    inline: [
      {
        label: "Edit auth method",
        icon: "pencil",
        disabledReason: () => (canEditAuth ? undefined : RESTRICTED),
        onSelect: (method) => setAuthForm({ method })
      }
    ],
    renderMenu: (method) => (
      <>
        <DropdownMenuItem onSelect={() => setAuthView(method)}>
          <Icon name="eye" />
          View auth method
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          disabledReason={canRevokeAuth ? undefined : RESTRICTED}
          onSelect={() => setRemovingAuth(method)}
        >
          <Icon name="trash" />
          Remove auth method
        </DropdownMenuItem>
      </>
    )
  };

  return (
    <div className={css.detailPage}>
      <Stack gap={24}>
        <PageHeader
          scope={scope}
          breadcrumb={[
            { label: "Organization machine identities", link: go.link(backHref(orgId)) }
          ]}
          title={identity.name}
          actions={
            <IdentityHeaderActions
              identity={identity}
              owned={isOwnIdentity}
              showAlerts={isOwnIdentity && !identity.projectId}
              canEdit={canEdit}
              canDelete={canDelete}
              onSetDisabled={
                isOwnIdentity && !identity.projectId ? () => setSettingDisabled(true) : undefined
              }
              onDelete={() => setDeleting(true)}
            />
          }
        />
        <DetailLayout
          asideLabel="Details"
          aside={
            <Card
              variant="framed"
              title="Details"
              action={
                <EditDetailsButton
                  label="Edit machine identity"
                  allowed={canEdit}
                  onClick={() => setEditing(true)}
                />
              }
            >
              <DataList
                variant="props"
                density="compact"
                items={[
                  ["Name", identity.name],
                  [
                    "Machine ID",
                    <TruncatedValue
                      key="id"
                      value={identity.id}
                      copyLabel="Copy machine ID to clipboard"
                    />
                  ],
                  [
                    "Status",
                    identity.isDisabled ? (
                      <DisabledIdentityBadge key="status" />
                    ) : (
                      <Badge key="status" tone="ok">
                        <Icon name="check" />
                        Active
                      </Badge>
                    )
                  ],
                  [
                    "Status",
                    identity.isDisabled ? (
                      <DisabledIdentityBadge key="status" />
                    ) : (
                      <Badge key="status" tone="ok">
                        <Icon name="check" />
                        Active
                      </Badge>
                    )
                  ],
                  [
                    "Managed by",
                    <Badge key="managed" tone="outline">
                      <Icon name="building" />
                      {isSubOrg && isOwnIdentity ? "Sub-organization" : "Organization"}
                    </Badge>
                  ],
                  ["Organization role", orgRoleName(roles, roleRef)],
                  [
                    isSubOrg && !isOwnIdentity ? "Joined sub-organization" : "Created",
                    formatDateTime(membership.createdAt)
                  ],
                  [
                    "Delete protection",
                    identity.hasDeleteProtection ? (
                      <Badge key="protection" tone="ok">
                        <Icon name="check" />
                        Enabled
                      </Badge>
                    ) : (
                      <Badge key="protection" tone="outline">
                        <Icon name="x" />
                        Disabled
                      </Badge>
                    )
                  ],
                  [
                    "Last login",
                    membership.lastLoginTime && membership.lastLoginAuthMethod ? (
                      `${formatDateTime(membership.lastLoginTime)} with ${authMethodName(membership.lastLoginAuthMethod)}`
                    ) : (
                      <Dash key="login" />
                    )
                  ],
                  ["Metadata", <MetadataBadges key="metadata" items={membership.metadata} />]
                ]}
              />
            </Card>
          }
        >
          <div className={css.column}>
            <Card
              variant="framed"
              title="Authentication"
              action={isOwnIdentity && !allConfigured ? addAuthButton : undefined}
            >
              {isOwnIdentity && methods.length > 0 && (
                <DataTable
                  label={`Auth methods for ${identity.name}`}
                  rows={methods}
                  columns={authColumns}
                  rowActions={authActions}
                  getRowId={(method) => method}
                  rowLabel={(method) => authMethodName(method)}
                />
              )}
              {isOwnIdentity && !methods.length && (
                <EmptyState
                  size="sm"
                  icon="lock"
                  title="This machine identity has no auth methods configured"
                />
              )}
              {!isOwnIdentity && (
                <EmptyState
                  size="sm"
                  icon="building"
                  title="Machine identity managed by organization"
                  actions={
                    <Button variant="outline" asChild>
                      <a href={accessLinks.orgIdentity(identity.orgId, identity.id)}>
                        Go to organization access control
                      </a>
                    </Button>
                  }
                />
              )}
            </Card>
            <ProjectMembershipsSection
              subject="identity"
              subjectId={identity.id}
              subjectName={identity.name}
              canEdit={canEdit}
            />
          </div>
        </DetailLayout>
      </Stack>
      {editing && <EditIdentityDialog membership={membership} open onOpenChange={setEditing} />}
      {authForm && (
        <AuthMethodFormSheet
          key={authForm.method ?? "new"}
          identity={authIdentity}
          method={authForm.method}
          open
          onOpenChange={(open) => !open && setAuthForm(undefined)}
        />
      )}
      {authView && (
        <AuthMethodViewSheet
          identity={authIdentity}
          method={authView}
          open
          onOpenChange={(open) => !open && setAuthView(undefined)}
          onEdit={() => {
            setAuthForm({ method: authView });
            setAuthView(undefined);
          }}
          onRemove={() => {
            setRemovingAuth(authView);
            setAuthView(undefined);
          }}
        />
      )}
      <RemoveAuthMethodDialog
        identity={authIdentity}
        method={removingAuth}
        onClose={() => setRemovingAuth(undefined)}
      />
      <SetIdentityDisabledDialog
        identity={settingDisabled ? identity : undefined}
        onClose={() => setSettingDisabled(false)}
        onConfirm={(isDisabled) =>
          setIdentityDisabled.mutateAsync({
            identityId: identity.id,
            organizationId: orgId,
            isDisabled
          })
        }
      />
      <RemoveIdentityDialog
        identity={deleting ? identity : undefined}
        owned={isOwnIdentity}
        onClose={() => setDeleting(false)}
        onRemoved={() => go(backHref(orgId))}
      />
    </div>
  );
};
