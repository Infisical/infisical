import { MongoAbility } from "@casl/ability";

import {
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultHookActions,
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext";
import { AgentVaultMemberType } from "@app/hooks/api/agentVault/enums";
import { TAgentVaultSession } from "@app/hooks/api/agentVault/types";

// A member sees only the skills they reach, under My resources. Every skill in the project is for whoever can change
// one.
export const canManageAgentVaultSkills = (permission: MongoAbility<ProjectPermissionSet>) =>
  [
    ProjectPermissionAgentVaultSkillActions.Create,
    ProjectPermissionAgentVaultSkillActions.Edit,
    ProjectPermissionAgentVaultSkillActions.Delete
  ].some((action) => permission.can(action, ProjectPermissionSub.AgentVaultSkills));

// The member rule set reads bundles, proxies and hooks, so a page that manages them checks a write action.
export const canManageAgentVaultAccessBundles = (permission: MongoAbility<ProjectPermissionSet>) =>
  [
    ProjectPermissionAgentVaultAccessBundleActions.Create,
    ProjectPermissionAgentVaultAccessBundleActions.Edit,
    ProjectPermissionAgentVaultAccessBundleActions.Delete,
    ProjectPermissionAgentVaultAccessBundleActions.ManageMembers
  ].some((action) => permission.can(action, ProjectPermissionSub.AgentVaultAccessBundles));

export const canManageAgentVaultProxies = (permission: MongoAbility<ProjectPermissionSet>) =>
  [
    ProjectPermissionAgentVaultProxyActions.Create,
    ProjectPermissionAgentVaultProxyActions.Edit,
    ProjectPermissionAgentVaultProxyActions.Delete
  ].some((action) => permission.can(action, ProjectPermissionSub.AgentVaultProxies));

export const canManageAgentVaultHooks = (permission: MongoAbility<ProjectPermissionSet>) =>
  [
    ProjectPermissionAgentVaultHookActions.Create,
    ProjectPermissionAgentVaultHookActions.Edit,
    ProjectPermissionAgentVaultHookActions.Delete
  ].some((action) => permission.can(action, ProjectPermissionSub.AgentVaultHooks));

// Granting a service or skill on its own takes the same permission as granting an access bundle.
export const canManageAgentVaultGrants = (permission: MongoAbility<ProjectPermissionSet>) =>
  permission.can(
    ProjectPermissionAgentVaultAccessBundleActions.ManageMembers,
    ProjectPermissionSub.AgentVaultAccessBundles
  );

// Services are written with Edit on access bundles, the check the API makes before any service change.
export const canManageAgentVaultServices = (permission: MongoAbility<ProjectPermissionSet>) =>
  permission.can(
    ProjectPermissionAgentVaultAccessBundleActions.Edit,
    ProjectPermissionSub.AgentVaultAccessBundles
  );

// Setting a project up is adding a service and connecting the first agent. Whether an agent has connected is read from
// everyone's sessions, so it takes read-any too.
export const canSetUpAgentVault = (permission: MongoAbility<ProjectPermissionSet>) =>
  canManageAgentVaultServices(permission) &&
  permission.can(
    ProjectPermissionAgentVaultSessionActions.ReadAny,
    ProjectPermissionSub.AgentVaultSessions
  );

const SESSION_ACTIONS = {
  edit: [
    ProjectPermissionAgentVaultSessionActions.Edit,
    ProjectPermissionAgentVaultSessionActions.EditAny
  ],
  revoke: [
    ProjectPermissionAgentVaultSessionActions.Revoke,
    ProjectPermissionAgentVaultSessionActions.RevokeAny
  ]
} as const;

// The API takes the plain action for every session and the -any one on top for a session someone else owns. The
// dashboard always acts as a user, so a session is the caller's own when a user with their id holds it.
export const canActOnAgentVaultSession = (
  permission: MongoAbility<ProjectPermissionSet>,
  userId: string,
  session: Pick<TAgentVaultSession, "actor">,
  change: keyof typeof SESSION_ACTIONS
) => {
  const [own, any] = SESSION_ACTIONS[change];
  const isOwn = session.actor.type === AgentVaultMemberType.User && session.actor.id === userId;
  return (
    permission.can(own, ProjectPermissionSub.AgentVaultSessions) &&
    (isOwn || permission.can(any, ProjectPermissionSub.AgentVaultSessions))
  );
};
