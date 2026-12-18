import { useState } from "react";
import { subject } from "@casl/ability";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@infisical/cipher/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { DetailLayout, Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { PageHeader } from "@infisical/cipher/ui/page-header";
import { CopyValue } from "@infisical/cipher/ui/sensitive-editor";
import { useParams } from "@tanstack/react-router";

import {
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { ActorType } from "@app/hooks/api/auditLogs/enums";
import { AgentVaultMemberType } from "@app/hooks/api/agentVault/enums";
import { ProjectType } from "@app/hooks/api/projects/types";
import { ProjectAccessControlTabs } from "@app/types/project";

import { copyText } from "../../clipboard";
import { useV4Adapter } from "../../data/adapters";
import { useV4Session } from "../../data/session/contract";
import { PageLoader } from "../../shell/project-gate";
import { IdentityAgentVaultSections } from "../../agent-vault/resources/identity-sections";
import { RoleValue, useAgentVaultRole } from "../product/agent-vault/shared";
import { accessLinks } from "../links";
import { useGo } from "../navigation";
import { useProjectPermission } from "../permissions";
import { formatDate } from "../roles";
import { failed, saved, toast } from "../toast";
import { AccessRestricted, Muted, RESTRICTED, projectPermission } from "../ui";
import { ProjectAccessExtras } from "./access-extras";
import { personName } from "./member-access";
import { type AssumeTarget, AssumePrivilegesDialog, RemoveMemberDialog } from "./member-dialogs";
import { MemberRolesSection } from "./member-roles";
import { PermissionAuditAction } from "./permission-audit-sheet";
import { accessLabel, accessNoun, canAssumeUserIn } from "./product";
import { useProjectScope } from "./scope";

export const ProjectMemberDetail = () => {
  const scope = useProjectScope();
  const { orgId, projectId } = scope;
  const { membershipId = "" } = useParams({ strict: false });
  const access = useV4Adapter("access");
  const go = useGo();
  const session = useV4Session();
  const { permission, isPending: permissionPending } = useProjectPermission(projectId);
  const query = access.useProjectUser(projectId, membershipId, scope.projectType);
  const agentVaultRole = useAgentVaultRole(
    projectId,
    AgentVaultMemberType.User,
    (entry) => entry.type === AgentVaultMemberType.User && entry.email === query.data?.user.email
  );
  const removeUsers = access.useRemoveProjectUsers();
  const [removing, setRemoving] = useState(false);
  const [assuming, setAssuming] = useState<AssumeTarget>();
  const listHref = accessLinks.project(scope, ProjectAccessControlTabs.Member);
  const breadcrumb = [{ label: `${accessLabel(scope.projectType, "users")}`, href: listHref }];

  if (permissionPending || query.isPending) return <PageLoader label="Loading user" />;
  if (!permission.can(ProjectPermissionMemberActions.Read, ProjectPermissionSub.Member))
    return (
      <Stack gap={24}>
        <PageHeader breadcrumb={breadcrumb} title={`${accessLabel(scope.projectType, "user")}`} />
        <AccessRestricted
          missing={[
            projectPermission(ProjectPermissionMemberActions.Read, ProjectPermissionSub.Member)
          ]}
        />
      </Stack>
    );

  const member = query.data;
  if (!member)
    return (
      <Stack gap={24}>
        <PageHeader breadcrumb={breadcrumb} title={`${accessLabel(scope.projectType, "user")}`} />
        <EmptyState title="User not found" />
      </Stack>
    );

  const { user } = member;
  const isSelf = user.email === session.user.email;
  const name = personName(user) ?? user.email;
  const assumable = canAssumeUserIn(scope.projectType);
  const canAssume = permission.can(
    ProjectPermissionMemberActions.AssumePrivileges,
    subject(ProjectPermissionSub.Member, { userEmail: user.email })
  );
  const canDelete = permission.can(
    ProjectPermissionMemberActions.Delete,
    ProjectPermissionSub.Member
  );

  const isCertManager = scope.projectType === ProjectType.CertificateManager;
  const isAgentVault = scope.projectType === ProjectType.AgentVault;

  const remove = async () => {
    setRemoving(false);
    try {
      await removeUsers.mutateAsync({
        orgId,
        usernames: [user.username],
        projectId,
        projectType: scope.projectType
      });
      saved(`Successfully removed user from ${accessNoun(scope.projectType)}`);
      go(listHref);
    } catch (error) {
      failed(`Failed to remove user from ${accessNoun(scope.projectType)}`, error);
    }
  };

  return (
    <Stack gap={24}>
      <PageHeader
        breadcrumb={breadcrumb}
        title={name}
        actions={
          <Inline gap={8}>
            {/* Agent Vault has two fixed roles, so there's nothing for a permission audit to explain. */}
            {!isCertManager && !isAgentVault && (
              <PermissionAuditAction
                projectId={projectId}
                projectType={scope.projectType}
                target={{ membershipId: member.id }}
                targetName={name}
              />
            )}
            {isSelf ? (
              <Badge
                reason="You cannot modify your own membership. Ask a project admin to make changes to your membership."
                tone="info"
                icon="info"
                size="control-sm"
                collapse
              >
                <span aria-hidden="true">You</span>
                <span className="sr-only">{`Your ${accessNoun(scope.projectType)} membership`}</span>
              </Badge>
            ) : (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" iconRight="more">
                    Options
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    onSelect={async () => {
                      if (await copyText(user.id))
                        toast({ tone: "neutral", title: "User ID copied to clipboard" });
                    }}
                  >
                    <Icon name="copy" />
                    Copy user ID
                  </DropdownMenuItem>
                  {assumable && (
                    <DropdownMenuItem
                      disabledReason={canAssume ? undefined : RESTRICTED}
                      onSelect={() => setAssuming({ id: user.id, type: ActorType.USER })}
                    >
                      <Icon name="user" />
                      Assume privileges
                    </DropdownMenuItem>
                  )}
                  {isAgentVault && (
                    <DropdownMenuItem onSelect={agentVaultRole.edit}>
                      <Icon name="pencil" />
                      Change role
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    disabledReason={canDelete ? undefined : RESTRICTED}
                    onSelect={() => setRemoving(true)}
                  >
                    <Icon name="trash" />
                    {`Remove user from ${accessNoun(scope.projectType)}`}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </Inline>
        }
      />
      <DetailLayout
        asideLabel="Details"
        aside={
          <Card variant="framed">
            <CardHeader>
              <CardTitle>Details</CardTitle>
            </CardHeader>
            <CardContent>
              <DataList
                variant="props"
                density="compact"
                items={[
                  ["Name", personName(user) ?? <Muted>-</Muted>],
                  [
                    "ID",
                    <CopyValue key="id" value={user.id} label="Copy user ID">
                      <code>{user.id}</code>
                    </CopyValue>
                  ],
                  ["Email", <CopyValue key="email" value={user.email} label="Copy user email" />],
                  ...(user.username !== user.email ? ([["Username", user.username]] as const) : []),
                  // Prototype: Agent Vault has one role per member, changed right where it's shown.
                  ...(isAgentVault
                    ? ([
                        [
                          "Role",
                          <RoleValue
                            key="role"
                            role={agentVaultRole.member?.role}
                            onEdit={agentVaultRole.edit}
                            disabledReason={isSelf ? "You cannot change your own role" : undefined}
                          />
                        ]
                      ] as const)
                    : []),
                  [`Joined ${accessNoun(scope.projectType)}`, formatDate(member.createdAt)]
                ]}
              />
            </CardContent>
          </Card>
        }
      >
        <Stack gap={24}>
          {!isAgentVault && (
            <MemberRolesSection member={member} projectId={projectId} isSelf={isSelf} />
          )}
          {/* Prototype: what this person can use, what they connected, and their agents' runs. */}
          {isAgentVault && (
            <IdentityAgentVaultSections
              orgId={orgId}
              projectId={projectId}
              name={name}
              isAdmin={member.roles.some((grant) => grant.role === "admin")}
            />
          )}
          <ProjectAccessExtras
            projectId={projectId}
            projectType={scope.projectType}
            readOnly={isSelf}
            roles={member.roles}
            target={{
              type: "user",
              membershipId: member.id,
              userId: user.id,
              email: user.email,
              name
            }}
          />
        </Stack>
      </DetailLayout>
      {isAgentVault && agentVaultRole.dialog}
      <RemoveMemberDialog
        name={removing ? name : undefined}
        onOpenChange={(next) => !next && setRemoving(false)}
        onConfirm={remove}
      />
      <AssumePrivilegesDialog
        projectId={projectId}
        target={assuming}
        onOpenChange={(next) => !next && setAssuming(undefined)}
      />
    </Stack>
  );
};
