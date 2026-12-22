import { type MouseEvent, type ReactNode, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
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
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { CopyValue } from "@infisical/cipher/ui/sensitive-editor";
import { Switch } from "@infisical/cipher/ui/switch";
import { useParams } from "@tanstack/react-router";
import { BanIcon, UserRoundXIcon } from "lucide-react";

import {
  OrgPermissionIdentityActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { supportsAssumePrivileges } from "@app/helpers/project";
import { AlertResourceType } from "@app/hooks/api/alerts/types";
import type { Identity } from "@app/hooks/api/identities/types";
import { ProjectType } from "@app/hooks/api/projects/types";
import { ProjectAccessControlTabs } from "@app/types/project";

import { copyText } from "../../clipboard";
import { ProviderLabel } from "../../components/provider-label";
import { ResourceAlertAction } from "../../components/resource-alerts";
import {
  ManagedBadge,
  ManagedResourceType,
  useTemplateManaged
} from "../../components/template-managed";
import { useV4Adapter } from "../../data/adapters";
import { PageLoader } from "../../shell/project-gate";
import { DisabledIdentityBadge, SetIdentityDisabledDialog } from "../identity-disable";
import { accessLinks } from "../links";
import { useGo } from "../navigation";
import { useOrgPermission, useProjectPermission } from "../permissions";
import { AgentVaultIdentityDelegationSection } from "../product/agent-vault/delegation";
import { formatDateTime } from "../roles";
import { failed, saved, toast } from "../toast";
import { AccessRestricted, EditDetailsButton, Muted, RESTRICTED, projectPermission } from "../ui";
import { ProjectAccessExtras } from "./access-extras";
import { ProjectIdentityAuthSection } from "./identity-auth";
import {
  AssumePrivilegesDialog,
  DELETE_PROTECTED,
  IdentityRemovalDialog,
  identitySubject,
  isProjectManaged,
  ManagedByBadge,
  type ProjectIdentityMembership
} from "./identity-common";
import { IdentityRoleDetailsSection } from "./identity-roles";
import { PermissionAuditAction } from "./permission-audit-sheet";
import { accessLabel, accessNoun, STANDALONE_PRODUCTS } from "./product";
import { useProjectScope } from "./scope";

import styles from "./identity.module.css";

type MetadataDraft = { key: string; value: string; id: string };

const RouteLink = ({ href, children }: { href: string; children: ReactNode }) => {
  const go = useGo();
  return (
    <a
      href={href}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        go(href);
      }}
    >
      {children}
    </a>
  );
};

const EditIdentityDialog = ({
  projectId,
  identity,
  open,
  onOpenChange,
  lockReason
}: {
  projectId: string;
  identity: Identity;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lockReason?: string;
}) => {
  const update = useV4Adapter("access").useUpdateProjectManagedIdentity();
  const [name, setName] = useState(identity.name);
  const [protection, setProtection] = useState(identity.hasDeleteProtection);
  const [metadata, setMetadata] = useState<MetadataDraft[]>(() =>
    (identity.metadata ?? []).map((entry) => ({
      key: entry.key,
      value: entry.value,
      id: crypto.randomUUID()
    }))
  );
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const setEntry = (id: string, patch: Partial<MetadataDraft>) =>
    setMetadata((current) =>
      current.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry))
    );
  const invalid =
    !name.trim() || metadata.some((entry) => !entry.key.trim() || !entry.value.trim());
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent pending={pending}>
        <DialogHeader>
          <DialogTitle>Edit project identity</DialogTitle>
        </DialogHeader>
        <form
          id="edit-project-identity"
          onSubmit={async (event) => {
            event.preventDefault();
            setSubmitted(true);
            if (invalid) return;
            setPending(true);
            try {
              await update.mutateAsync({
                projectId,
                identityId: identity.id,
                name: name.trim(),
                hasDeleteProtection: protection,
                metadata: metadata.map(({ key, value }) => ({
                  key: key.trim(),
                  value: value.trim()
                }))
              });
              saved("Successfully updated machine identity");
              onOpenChange(false);
            } catch (error) {
              failed("Failed to update machine identity", error);
            } finally {
              setPending(false);
            }
          }}
        >
          <Stack gap={16}>
            <Field label="Name" error={submitted && !name.trim() ? "Required" : undefined}>
              <Input
                autoFocus
                placeholder="Machine 1"
                autoComplete="off"
                name="project-identity-name"
                value={name}
                invalid={submitted && !name.trim()}
                disabledReason={lockReason}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Switch
              label="Delete protection"
              checked={protection}
              disabledReason={lockReason}
              onChange={setProtection}
            />
            <Stack gap={8}>
              <span className={styles.sectionLabel}>Metadata</span>
              <div className={styles.metadataBox} data-empty={metadata.length ? undefined : ""}>
                {metadata.length === 0
                  ? "No metadata entries. Select add entry below to add one."
                  : metadata.map((entry, index) => (
                      <div key={entry.id} className={styles.metadataRow}>
                        <div className={styles.metadataField}>
                          <Field
                            label={index === 0 ? "Key" : undefined}
                            error={submitted && !entry.key.trim() ? "Required" : undefined}
                          >
                            <Input
                              aria-label="Key"
                              value={entry.key}
                              invalid={submitted && !entry.key.trim()}
                              onChange={(event) => setEntry(entry.id, { key: event.target.value })}
                            />
                          </Field>
                        </div>
                        <div className={styles.metadataField}>
                          <Field
                            label={index === 0 ? "Value" : undefined}
                            error={submitted && !entry.value.trim() ? "Required" : undefined}
                          >
                            <Input
                              aria-label="Value"
                              value={entry.value}
                              invalid={submitted && !entry.value.trim()}
                              onChange={(event) =>
                                setEntry(entry.id, { value: event.target.value })
                              }
                            />
                          </Field>
                        </div>
                        <div className={styles.metadataRemove}>
                          <Button
                            type="button"
                            variant="danger-ghost"
                            icon="trash"
                            iconOnly
                            onClick={() =>
                              setMetadata((current) =>
                                current.filter((item) => item.id !== entry.id)
                              )
                            }
                          >
                            Remove metadata entry
                          </Button>
                        </div>
                      </div>
                    ))}
              </div>
              <div>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  icon="plus"
                  onClick={() =>
                    setMetadata((current) => [
                      ...current,
                      { key: "", value: "", id: crypto.randomUUID() }
                    ])
                  }
                >
                  Add entry
                </Button>
              </div>
            </Stack>
          </Stack>
        </form>
        <DialogFooter>
          <Button
            variant="ghost"
            disabledReason={pending ? "Wait for the update to finish" : undefined}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button variant="accent" type="submit" form="edit-project-identity" loading={pending}>
            Update
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

const DetailsCard = ({
  membership,
  canEdit,
  onEdit
}: {
  membership: ProjectIdentityMembership;
  canEdit: boolean;
  onEdit: () => void;
}) => {
  const scope = useProjectScope();
  const { identity } = membership;
  const isOrgIdentity = !isProjectManaged(identity);
  const metadata = identity.metadata ?? [];
  return (
    <Card
      variant="framed"
      title="Details"
      action={
        isOrgIdentity ? undefined : (
          <EditDetailsButton label="Edit machine identity" allowed={canEdit} onClick={onEdit} />
        )
      }
    >
      <DataList
        variant="props"
        density="compact"
        items={[
          ["Name", identity.name],
          [
            "Machine ID",
            <CopyValue key="id" value={identity.id} label="Copy machine ID">
              <code>{identity.id}</code>
            </CopyValue>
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
          ["Managed by", <ManagedByBadge key="managed" identity={identity} />],
          [
            "Metadata",
            metadata.length ? (
              <span key="metadata" className={styles.pairs}>
                {metadata.map((entry) => (
                  <span key={entry.id} className={styles.pair}>
                    <Badge tone="soft" mono>
                      {entry.key}
                    </Badge>
                    <Badge tone="outline" mono>
                      {entry.value}
                    </Badge>
                  </span>
                ))}
              </span>
            ) : (
              <Muted key="metadata">-</Muted>
            )
          ],
          [
            isOrgIdentity ? `Joined ${accessNoun(scope.projectType)}` : "Created",
            formatDateTime(membership.createdAt)
          ],
          ...(isOrgIdentity
            ? []
            : ([
                [
                  "Last login method",
                  membership.lastLoginAuthMethod ? (
                    <ProviderLabel
                      key="method"
                      kind="identity-auth"
                      value={membership.lastLoginAuthMethod}
                    />
                  ) : (
                    <Muted key="method">-</Muted>
                  )
                ],
                [
                  "Last logged in",
                  membership.lastLoginTime ? (
                    formatDateTime(membership.lastLoginTime)
                  ) : (
                    <Muted key="login">-</Muted>
                  )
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
                      <Icon icon={BanIcon} />
                      Disabled
                    </Badge>
                  )
                ]
              ] as [string, ReactNode][]))
        ]}
      />
    </Card>
  );
};

const OrgManagedAuthCard = ({ identity }: { identity: Identity }) => {
  const { permission } = useOrgPermission();
  return (
    <Card variant="framed" title="Authentication">
      <Alert tone="info" title="Machine identity managed by organization">
        {permission.can(OrgPermissionIdentityActions.Read, OrgPermissionSubjects.Identity) ? (
          <>
            {"To make changes, "}
            <Button variant="link" asChild>
              <RouteLink href={accessLinks.orgIdentity(identity.orgId, identity.id)}>
                go to organization access control
              </RouteLink>
            </Button>
            .
          </>
        ) : (
          "Ask an organization admin to make changes."
        )}
      </Alert>
    </Card>
  );
};

const IdentityHeaderInsights = ({
  identity,
  canEdit
}: {
  identity: Identity;
  canEdit: boolean;
}) => {
  const scope = useProjectScope();
  return (
    <>
      <ResourceAlertAction
        resourceType={AlertResourceType.IdentityAuthentication}
        resourceId={identity.id}
        projectId={isProjectManaged(identity) ? scope.projectId : undefined}
        canEdit={canEdit}
        readOnly={!isProjectManaged(identity)}
      />
      {!STANDALONE_PRODUCTS.includes(scope.projectType) && (
        <PermissionAuditAction
          projectId={scope.projectId}
          projectType={scope.projectType}
          target={{ identityId: identity.id }}
          targetName={identity.name}
        />
      )}
    </>
  );
};

export const ProjectIdentityDetail = () => {
  const scope = useProjectScope();
  const { orgId, projectId } = scope;
  const { identityId = "" } = useParams({ strict: false });
  const go = useGo();
  const { permission, isPending: permissionPending } = useProjectPermission(projectId);
  const access = useV4Adapter("access");
  const { data: membership, isPending } = access.useProjectIdentity(
    projectId,
    identityId,
    scope.projectType
  );
  const setIdentityDisabled = access.useSetProjectManagedIdentityDisabled();
  const [settingDisabled, setSettingDisabled] = useState(false);
  const [editing, setEditing] = useState(false);
  const projectTemplate = useTemplateManaged(projectId, ManagedResourceType.Membership);
  const [assuming, setAssuming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const listHref = accessLinks.project(scope, ProjectAccessControlTabs.Identities);

  const breadcrumb = [
    { label: accessLabel(scope.projectType, "machine identities"), link: go.link(listHref) }
  ];

  if (permissionPending || isPending) return <PageLoader label="Loading machine identity" />;

  if (!permission.can(ProjectPermissionIdentityActions.Read, ProjectPermissionSub.Identity))
    return (
      <Stack gap={24}>
        <PageHeader breadcrumb={breadcrumb} title="Machine identity" />
        <AccessRestricted
          missing={[
            projectPermission(ProjectPermissionIdentityActions.Read, ProjectPermissionSub.Identity)
          ]}
        />
      </Stack>
    );

  if (!membership)
    return (
      <Stack gap={24}>
        <PageHeader breadcrumb={breadcrumb} title="Machine identity" />
        <EmptyState icon="search" title="Machine identity not found" />
      </Stack>
    );

  const { identity } = membership;
  const isProjectIdentity = isProjectManaged(identity);
  const deleteBlocked = isProjectIdentity && identity.hasDeleteProtection;
  const target = identitySubject(identity.id);
  const canEdit = permission.can(ProjectPermissionIdentityActions.Edit, target);
  const canDelete = permission.can(ProjectPermissionIdentityActions.Delete, target);
  const canAssume =
    supportsAssumePrivileges(scope.projectType) &&
    permission.can(ProjectPermissionIdentityActions.AssumePrivileges, target);
  const lockReason =
    projectTemplate.isManagedMembership(membership.id) ||
    projectTemplate.isManagedIdentity(identity.id)
      ? projectTemplate.reason
      : undefined;

  return (
    <Stack gap={24}>
      <PageHeader
        breadcrumb={breadcrumb}
        title={identity.name}
        badges={
          lockReason ? <ManagedBadge resourceType={ManagedResourceType.Membership} /> : undefined
        }
        actions={
          <Inline gap={8}>
            <IdentityHeaderInsights identity={identity} canEdit={canEdit} />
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
                      toast({
                        tone: "neutral",
                        title: "Machine ID copied to clipboard"
                      });
                  }}
                >
                  <Icon name="copy" />
                  Copy machine ID
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabledReason={canAssume ? undefined : RESTRICTED}
                  onSelect={() => setAssuming(true)}
                >
                  <Icon name="user" />
                  Assume privileges
                </DropdownMenuItem>
                {isProjectIdentity && (
                  <DropdownMenuItem
                    disabledReason={canEdit ? undefined : RESTRICTED}
                    onSelect={() => setSettingDisabled(true)}
                  >
                    <Icon name={identity.isDisabled ? "check" : "pause"} />
                    {identity.isDisabled ? "Enable machine identity" : "Disable machine identity"}
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  disabledReason={
                    lockReason ||
                    (!canDelete && RESTRICTED) ||
                    (deleteBlocked ? DELETE_PROTECTED : undefined)
                  }
                  onSelect={() => setRemoving(true)}
                >
                  {isProjectIdentity ? <Icon name="trash" /> : <Icon icon={UserRoundXIcon} />}
                  {isProjectIdentity
                    ? "Delete machine identity"
                    : `Remove from ${accessNoun(scope.projectType)}`}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </Inline>
        }
      />
      <DetailLayout
        asideLabel="Details"
        aside={
          <DetailsCard membership={membership} canEdit={canEdit} onEdit={() => setEditing(true)} />
        }
      >
        <Stack gap={24}>
          {isProjectIdentity ? (
            <ProjectIdentityAuthSection identity={identity} projectId={projectId} />
          ) : (
            <OrgManagedAuthCard identity={identity} />
          )}
          {scope.projectType === ProjectType.AgentVault ? (
            <AgentVaultIdentityDelegationSection
              machineIdentityId={identity.id}
              machineIdentityName={identity.name}
            />
          ) : (
            <IdentityRoleDetailsSection projectId={projectId} membership={membership} />
          )}
          <ProjectAccessExtras
            projectId={projectId}
            projectType={scope.projectType}
            roles={membership.roles}
            target={{ type: "identity", identityId: identity.id, name: identity.name }}
          />
        </Stack>
      </DetailLayout>
      {editing && (
        <EditIdentityDialog
          projectId={projectId}
          identity={identity}
          open={editing}
          onOpenChange={setEditing}
          lockReason={
            projectTemplate.isManagedIdentity(identity.id) ? projectTemplate.reason : undefined
          }
        />
      )}
      <AssumePrivilegesDialog
        orgId={orgId}
        projectId={projectId}
        identityId={assuming ? identity.id : undefined}
        onOpenChange={setAssuming}
      />
      <SetIdentityDisabledDialog
        identity={settingDisabled ? identity : undefined}
        onClose={() => setSettingDisabled(false)}
        onConfirm={(isDisabled) =>
          setIdentityDisabled.mutateAsync({ identityId: identity.id, projectId, isDisabled })
        }
      />
      <IdentityRemovalDialog
        projectId={projectId}
        identity={removing ? identity : undefined}
        from="detail"
        onOpenChange={setRemoving}
        onDone={() => go(listHref)}
      />
    </Stack>
  );
};
