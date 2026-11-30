import { useMemo, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field } from "@infisical/cipher/ui/field";
import { Stack } from "@infisical/cipher/ui/layout";
import { MultiSelect } from "@infisical/cipher/ui/multi-select";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { useNavigate, useSearch } from "@tanstack/react-router";

import { CustomRolesUpgradeIntent } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import {
  ProjectPermissionActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { isValidEmail, normalizeEmail } from "@app/helpers/email";
import { ProjectType, ProjectVersion } from "@app/hooks/api/projects/types";
import { ProjectAccessControlTabs } from "@app/types/project";

import { useFieldErrors } from "../../components/use-field-errors";
import { useV4Adapter } from "../../data/adapters";
import { UpgradeGate } from "../../license";
import { useBillingSubscription } from "../../license/product-icon";
import { useResolveV4Href } from "../../resolveV4Href";
import { accessLinks } from "../links";
import { useOrgId, useOrgPermission, useProjectPermission } from "../permissions";
import { roleOptions } from "../roles";
import { readableFailure, saved } from "../toast";
import { personName, useMemberRoleAccess } from "./member-access";
import { accessNoun, accessThe, accessThis } from "./product";
import { useProjectScope } from "./scope";

const AddMemberFlow = ({
  projectId,
  onOpenChange
}: {
  projectId: string;
  onOpenChange: (open: boolean) => void;
}) => {
  const orgId = useOrgId();
  const scope = useProjectScope();
  const access = useV4Adapter("access");
  const { permission: orgPermission } = useOrgPermission();
  const { permission: projectPermission } = useProjectPermission(projectId);
  const members = access.useProjectUsers(projectId);
  const availableUsers = access.useAvailableProjectUsers(projectId, scope.projectType);
  const orgUsers = access.useOrgUsers(orgId, {
    enabled: orgPermission.can(OrgPermissionMemberActions.Read, OrgPermissionSubjects.Member)
  });
  const project = access.useProject(projectId);
  const { assignable, refetchRoles } = useMemberRoleAccess(projectId);
  const subscription = useBillingSubscription();
  const resolveHref = useResolveV4Href();
  const [upgradeOpen, setUpgradeOpen] = useState(false);
  const addUsers = access.useAddProjectUsers();
  const navigate = useNavigate();
  const requesterEmail = useSearch({
    strict: false,
    select: (search) => (search as { requesterEmail?: string }).requesterEmail
  });
  const [picked, setPicked] = useState<string[]>();
  const [roles, setRoles] = useState<string[]>([]);
  const [invited, setInvited] = useState<string[]>([]);
  const [completed, setCompleted] = useState(false);
  const fields = useFieldErrors<"users" | "roles">();

  const canAdd = projectPermission.can(
    ProjectPermissionMemberActions.Create,
    ProjectPermissionSub.Member
  );
  const canCreateRole =
    scope.projectType === ProjectType.SecretManager &&
    projectPermission.can(ProjectPermissionActions.Create, ProjectPermissionSub.Role);
  const loadFailed = Boolean(members.error || availableUsers.error);
  const canInvite = orgPermission.can(
    OrgPermissionMemberActions.Create,
    OrgPermissionSubjects.Member
  );
  const available = useMemo(() => availableUsers.data ?? [], [availableUsers.data]);
  const requester = requesterEmail
    ? available.find((user) => user.username === requesterEmail)
    : undefined;
  const isRequesterMember = Boolean(
    requesterEmail && members.data?.some((member) => member.user.username === requesterEmail)
  );
  const users = picked ?? (requester && !isRequesterMember ? [requester.username] : []);
  const setUsers = (next: string[] | ((current: string[]) => string[])) =>
    setPicked(typeof next === "function" ? next(users) : next);
  const known = useMemo(
    () =>
      new Set([
        ...(members.data ?? []).flatMap((member) => [member.user.username, member.user.email]),
        ...available.flatMap((user) => [user.username, user.email]),
        ...(orgUsers.data ?? []).flatMap(({ user, membership }) => [
          user.username,
          user.email,
          membership?.inviteEmail
        ])
      ]),
    [members.data, available, orgUsers.data]
  );
  const options = [
    ...available.map((user) => ({
      value: user.username,
      label: personName(user) ?? user.email ?? user.username
    })),
    ...invited.map((email) => ({ value: email, label: email }))
  ];

  const emptyText = `All organization members are already assigned to ${accessThis(scope.projectType)}.`;
  const noMatchText = canInvite
    ? "Invite new users to your organization by typing out their email address."
    : "No users match your search";

  const close = () => {
    if (requesterEmail)
      navigate({
        to: ".",
        search: (prev: object) => ({ ...prev, requesterEmail: "" }),
        replace: true
      });
    onOpenChange(false);
  };
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: !completed && (picked !== undefined || roles.length > 0),
    onDiscard: close
  });

  return (
    <>
      <MultiStep
        variant="dialog"
        open
        title={`Add users to ${accessThe(scope.projectType)}`}
        description="Users get an email with instructions to join."
        completeLabel="Add members"
        onOpenChange={(next) => !next && requestDiscard()}
        onComplete={async () => {
          if (project.data?.version === ProjectVersion.V1)
            return {
              message: `Please upgrade ${accessThe(scope.projectType)} to invite new members to ${accessThe(scope.projectType)}.`
            };
          await addUsers
            .mutateAsync({
              usernames: users,
              orgId,
              projectId,
              projectType: scope.projectType,
              roleSlugs: roles
            })
            .catch(readableFailure(`Couldn't add users to ${accessThe(scope.projectType)}`));
          saved(`Successfully added user to ${accessThe(scope.projectType)}`);
          setCompleted(true);
          close();
          return true;
        }}
        steps={[
          {
            title: "Add users",
            disabledReason:
              (!canAdd &&
                `You don't have permission to add users to ${accessThis(scope.projectType)}.`) ||
              (loadFailed && "Couldn't load member options") ||
              undefined,
            validate: () =>
              fields.check({
                users: !users.length && "Select at least one user",
                roles: !roles.length && "Select at least one role"
              }),
            content: (
              <Stack gap={16}>
                {!canAdd && (
                  <Alert
                    tone="warn"
                    title="Permission required"
                  >{`You don't have permission to add users to ${accessThis(scope.projectType)}.`}</Alert>
                )}
                {loadFailed && (
                  <Alert tone="bad" title="Could not load member options">
                    Refresh the page to try again.
                  </Alert>
                )}
                {isRequesterMember && (
                  <Alert
                    tone="bad"
                    title={`The requested user is already part of ${accessThe(scope.projectType)}`}
                  />
                )}
                {requester && !isRequesterMember && (
                  <Alert
                    tone="info"
                    title={`Assign a role to give ${personName(requester) ?? requester.email ?? requester.username} access`}
                  />
                )}
                <Field
                  label={`Invite users to ${accessNoun(scope.projectType)}`}
                  name="users"
                  error={fields.errors.users}
                >
                  <Combobox
                    multiple
                    label={`Invite users to ${accessNoun(scope.projectType)}`}
                    placeholder="Add one or more users..."
                    disabled={availableUsers.isPending}
                    emptyText={emptyText}
                    noMatchText={noMatchText}
                    options={options}
                    value={users}
                    onChange={(next) => {
                      setUsers(next);
                      fields.clear("users");
                    }}
                    createLabel={(query) => `Invite ${query}`}
                    onCreate={
                      canInvite
                        ? (query) => {
                            const email = normalizeEmail(query);
                            if (!isValidEmail(email) || known.has(email))
                              throw new Error(
                                "Enter an email address that isn't already in this organization"
                              );
                            setInvited((current) => [...new Set([...current, email])]);
                            setUsers((current) => [...new Set([...current, email])]);
                            fields.clear("users");
                          }
                        : undefined
                    }
                  />
                </Field>
                <Field label="Roles" name="roles" error={fields.errors.roles}>
                  <MultiSelect
                    label="Roles"
                    placeholder="Select roles..."
                    searchable
                    options={roleOptions(assignable)}
                    value={roles}
                    onChange={(next) => {
                      setRoles(next);
                      fields.clear("roles");
                    }}
                    onOpenChange={(isOpen) => {
                      if (isOpen) refetchRoles?.();
                    }}
                    createAction={
                      canCreateRole
                        ? {
                            label: "Create custom role",
                            onSelect: () => {
                              if (subscription && !subscription.rbac) {
                                setUpgradeOpen(true);
                                return;
                              }
                              window.open(
                                resolveHref(
                                  `${accessLinks.project(scope, ProjectAccessControlTabs.Roles)}&createRole=true`
                                ),
                                "_blank",
                                "noopener"
                              );
                            }
                          }
                        : undefined
                    }
                  />
                </Field>
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} />
      <UpgradeGate
        paywallKey="project.role"
        isOpen={upgradeOpen}
        onOpenChange={setUpgradeOpen}
        intent={{ ...CustomRolesUpgradeIntent, isEnterpriseFeature: false }}
      />
    </>
  );
};

export const AddMemberDialog = ({
  projectId,
  open,
  onOpenChange
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) => (open ? <AddMemberFlow projectId={projectId} onOpenChange={onOpenChange} /> : null);
