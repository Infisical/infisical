import { Knex } from "knex";

import {
  AccessScope,
  ProjectMembershipRole,
  ProjectType,
  RESOURCE_SCOPE,
  ResourceType,
  TMemberships
} from "@app/db/schemas";
import { AGENT_VAULT_GRANT_RESOURCE_TYPES } from "@app/domains/agent-vault/agent-vault/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  ProjectPermission,
  ProjectPermissionGroupActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { TFederatedAccountService } from "@app/domains/platform/user-accounts/ce/module";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { PgSqlLock } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { lockMembershipsById, TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { assertWillRetainProjectAdmin, roleNeedsPrivilegeBoundary } from "@app/services/membership/membership-fns";
import { TMembershipRoleDALFactory } from "@app/services/membership/membership-role-dal";
import { lockAndAssertActiveOrgAccess } from "@app/services/org/org-access-fns";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectAccessRequestDALFactory } from "@app/services/project/project-access-request-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TAgentVaultGitHubService } from "../agent-vault-github/agent-vault-github-service";
import {
  clearPersonalValuesAfterRevoke,
  TClearPersonalValuesDeps
} from "../agent-vault-personal-value/agent-vault-personal-value-fns";
import { resolveAgentVaultActorNames, TAgentVaultActorName } from "../agent-vault/agent-vault-actor-name-fns";
import {
  AGENT_VAULT_ACTOR_COLUMN,
  AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE,
  AgentVaultMemberType,
  TAgentVaultActorColumn
} from "../agent-vault/agent-vault-enums";
import { TAgentVaultMemberDALFactory } from "./agent-vault-member-dal";

type TAgentVaultMembershipServiceFactoryDep = {
  federatedAccountService: Pick<TFederatedAccountService, "queryOrgMemberAccounts">;
  agentVaultMemberDAL: Pick<TAgentVaultMemberDALFactory, "findProductMembers" | "findAvailableActors">;
  agentVaultGitHubService: Pick<TAgentVaultGitHubService, "revokeForGrants" | "revokeSessionCredential">;
  membershipDAL: Pick<TMembershipDALFactory, "insertMany" | "find" | "transaction" | "delete">;
  machineIdentityService: Pick<TIdentityService, "findByIds">;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "find" | "insertMany" | "delete">;
  groupDAL: Pick<TGroupDALFactory, "find">;
  projectAccessRequestDAL: Pick<TProjectAccessRequestDALFactory, "delete">;
  userDAL: Pick<TUserDALFactory, "find">;
  orgDAL: Pick<TOrgDALFactory, "findById" | "findActorsWithActiveOrgAccess" | "lockActorsForOrgAccess">;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission" | "getProjectPermissionByRoles">;
} & TClearPersonalValuesDeps;

export type TAgentVaultMembershipServiceFactory = ReturnType<typeof agentVaultMembershipServiceFactory>;

export type TListAgentVaultProductMembersDTO = {
  projectId: string;
  ctx: TActorContext;
};

export type TListAgentVaultMembersDTO = {
  projectId: string;
  actorType?: AgentVaultMemberType;
  search?: string;
  limit: number;
  offset: number;
  ctx: TActorContext;
};

export type TAgentVaultActorRef = { type: AgentVaultMemberType; id: string };

type TAgentVaultNamedActor = TAgentVaultActorRef & { identifier: string };

export type TAgentVaultMemberIds = {
  userIds: string[];
  groupIds: string[];
  machineIdentityIds: string[];
};

export type TAddAgentVaultProductMembersDTO = TAgentVaultMemberIds & {
  projectId: string;
  emails: string[];
  usernames?: string[];
  role: ProjectMembershipRole.Admin | ProjectMembershipRole.Member;
  ctx: TActorContext;
};

export type TUpdateAgentVaultProductMembersDTO = TAgentVaultMemberIds & {
  projectId: string;
  role: string;
  ctx: TActorContext;
};

export type TRevokeAgentVaultProductMembersDTO = TAgentVaultMemberIds & {
  projectId: string;
  ctx: TActorContext;
};

// actorName is for the audit body; the response schemas do not select it.
type TAgentVaultAuditedActor = TAgentVaultActorRef & { actorName?: TAgentVaultActorName };

type TAgentVaultWrittenMember = TAgentVaultAuditedActor & {
  role: string;
  addedAt: Date;
};

type TAgentVaultMemberWriteResult<TMember> = Promise<{
  members: TMember[];
  skipped: TAgentVaultNamedActor[];
}>;

type TMemberChange = "add" | "edit" | "remove";

const MEMBER_CHANGE_ACTIONS = {
  add: {
    user: ProjectPermissionMemberActions.Create,
    group: ProjectPermissionGroupActions.Create,
    identity: ProjectPermissionIdentityActions.Create
  },
  edit: {
    user: ProjectPermissionMemberActions.Edit,
    group: ProjectPermissionGroupActions.Edit,
    identity: ProjectPermissionIdentityActions.Edit
  },
  remove: {
    user: ProjectPermissionMemberActions.Delete,
    group: ProjectPermissionGroupActions.Delete,
    identity: ProjectPermissionIdentityActions.Delete
  }
} as const;

// The role-assignment action on each kind of member, and the fields its conditions can match on, as Secrets Management's
// membership routes check them.
const ROLE_ASSIGNMENT = {
  [AgentVaultMemberType.User]: {
    actions: [ProjectPermissionMemberActions.AssignRole, ProjectPermissionMemberActions.GrantPrivileges],
    subject: ProjectPermissionSub.Member,
    fields: (_id: string, name?: TAgentVaultActorName) => ({ userEmail: name?.email ?? undefined })
  },
  [AgentVaultMemberType.Group]: {
    actions: [ProjectPermissionGroupActions.AssignRole, ProjectPermissionGroupActions.GrantPrivileges],
    subject: ProjectPermissionSub.Groups,
    fields: (_id: string, name?: TAgentVaultActorName) => ({ groupName: name?.name })
  },
  [AgentVaultMemberType.MachineIdentity]: {
    actions: [ProjectPermissionIdentityActions.AssignRole, ProjectPermissionIdentityActions.GrantPrivileges],
    subject: ProjectPermissionSub.Identity,
    fields: (id: string) => ({ identityId: id })
  }
} as const;

const VALID_PRODUCT_ROLES: string[] = [ProjectMembershipRole.Admin, ProjectMembershipRole.Member];

const ALL_ACTOR_TYPES = [AgentVaultMemberType.User, AgentVaultMemberType.Group, AgentVaultMemberType.MachineIdentity];

// An empty request is checked as every kind, so it still needs the full set rather than none.
const memberTypesOf = ({
  userIds,
  groupIds,
  machineIdentityIds,
  emails = []
}: TAgentVaultMemberIds & { emails?: string[] }) => {
  const types = [
    ...(userIds.length || emails.length ? [AgentVaultMemberType.User] : []),
    ...(groupIds.length ? [AgentVaultMemberType.Group] : []),
    ...(machineIdentityIds.length ? [AgentVaultMemberType.MachineIdentity] : [])
  ];
  return types.length ? types : ALL_ACTOR_TYPES;
};

const isSelf = (actor: TAgentVaultActorRef, ctx: TActorContext) =>
  (actor.type === AgentVaultMemberType.User &&
    ctx.principal.type === ActorType.USER &&
    actor.id === ctx.principal.id) ||
  (actor.type === AgentVaultMemberType.MachineIdentity &&
    ctx.principal.type === ActorType.IDENTITY &&
    actor.id === ctx.principal.id);

export const agentVaultMembershipServiceFactory = ({
  federatedAccountService,
  agentVaultMemberDAL,
  agentVaultGitHubService,
  membershipDAL,
  machineIdentityService,
  membershipRoleDAL,
  groupDAL,
  projectAccessRequestDAL,
  userDAL,
  orgDAL,
  projectPermissionService,
  agentVaultPersonalValueDAL,
  userGroupMembershipDAL,
  identityGroupMembershipDAL
}: TAgentVaultMembershipServiceFactoryDep) => {
  const getActorPermission = (projectId: string, ctx: TActorContext) =>
    projectPermissionService.getProjectPermission({ actor: ctx, projectId, type: ProjectType.AgentVault });

  // Each kind of member takes the action on its own subject, so a role can manage users without identities.
  const assertCanChangeActorTypes = (
    permission: ProjectPermission,
    change: TMemberChange,
    types: AgentVaultMemberType[]
  ) => {
    types.forEach((type) => {
      if (type === AgentVaultMemberType.User) {
        permission.assert({ action: MEMBER_CHANGE_ACTIONS[change].user, subject: ProjectPermissionSub.Member });
      } else if (type === AgentVaultMemberType.Group) {
        permission.assert({ action: MEMBER_CHANGE_ACTIONS[change].group, subject: ProjectPermissionSub.Groups });
      } else {
        permission.assert({ action: MEMBER_CHANGE_ACTIONS[change].identity, subject: ProjectPermissionSub.Identity });
      }
    });
  };

  const canChangeActorType = (permission: ProjectPermission, change: TMemberChange, type: AgentVaultMemberType) => {
    if (type === AgentVaultMemberType.User) {
      return permission.can({ action: MEMBER_CHANGE_ACTIONS[change].user, subject: ProjectPermissionSub.Member });
    }
    if (type === AgentVaultMemberType.Group) {
      return permission.can({ action: MEMBER_CHANGE_ACTIONS[change].group, subject: ProjectPermissionSub.Groups });
    }
    return permission.can({ action: MEMBER_CHANGE_ACTIONS[change].identity, subject: ProjectPermissionSub.Identity });
  };

  const checkCanChangeMembers = async (
    projectId: string,
    ctx: TActorContext,
    change: TMemberChange,
    types: AgentVaultMemberType[]
  ) => {
    const permission = await getActorPermission(projectId, ctx);
    assertCanChangeActorTypes(permission, change, types);
    return permission;
  };

  const canReadActorType = (permission: ProjectPermission, type: AgentVaultMemberType) => {
    if (type === AgentVaultMemberType.User) {
      return permission.can({ action: ProjectPermissionMemberActions.Read, subject: ProjectPermissionSub.Member });
    }
    if (type === AgentVaultMemberType.Group) {
      return permission.can({ action: ProjectPermissionGroupActions.Read, subject: ProjectPermissionSub.Groups });
    }
    return permission.can({ action: ProjectPermissionIdentityActions.Read, subject: ProjectPermissionSub.Identity });
  };

  const assertCanReadActorType = (permission: ProjectPermission, type: AgentVaultMemberType) => {
    if (type === AgentVaultMemberType.User) {
      permission.assert({ action: ProjectPermissionMemberActions.Read, subject: ProjectPermissionSub.Member });
      return;
    }
    if (type === AgentVaultMemberType.Group) {
      permission.assert({ action: ProjectPermissionGroupActions.Read, subject: ProjectPermissionSub.Groups });
      return;
    }
    permission.assert({ action: ProjectPermissionIdentityActions.Read, subject: ProjectPermissionSub.Identity });
  };

  const listProductMembers = async ({
    projectId,
    actorType,
    search,
    limit,
    offset,
    ctx
  }: TListAgentVaultMembersDTO) => {
    const permission = await getActorPermission(projectId, ctx);

    const asked = actorType ? [actorType] : ALL_ACTOR_TYPES;
    const readable = asked.filter((type) => canReadActorType(permission, type));
    if (!readable.length) assertCanReadActorType(permission, asked[0]);

    return agentVaultMemberDAL.findProductMembers({
      projectId,
      orgId: ctx.org.id,
      actorTypes: readable,
      search,
      limit,
      offset
    });
  };

  const listAvailableProductMembers = async ({
    projectId,
    actorType,
    search,
    limit,
    offset,
    ctx
  }: TListAgentVaultMembersDTO) => {
    const permission = await getActorPermission(projectId, ctx);
    const asked = actorType ? [actorType] : ALL_ACTOR_TYPES;
    // Only kinds the caller could add are offered, so each has to be both readable and addable.
    const readable = asked.filter(
      (type) => canReadActorType(permission, type) && canChangeActorType(permission, "add", type)
    );
    if (!readable.length) {
      assertCanReadActorType(permission, asked[0]);
      assertCanChangeActorTypes(permission, "add", [asked[0]]);
    }

    return agentVaultMemberDAL.findAvailableActors({
      projectId,
      orgId: ctx.org.id,
      actorTypes: readable,
      search,
      limit,
      offset
    });
  };

  const assertValidRole = (role: string) => {
    if (!VALID_PRODUCT_ROLES.includes(role)) {
      throw new BadRequestError({
        message: `Invalid product role '${role}'. Expected: ${VALID_PRODUCT_ROLES.join(", ")}`
      });
    }
  };

  const actorKey = (actor: TAgentVaultActorRef) => `${actor.type}:${actor.id}`;

  const named = (actors: { type: AgentVaultMemberType; id: string }[], type: AgentVaultMemberType) =>
    actors.filter((actor) => actor.type === type).map((actor) => actor.id);

  const resolveNamedActors = async (
    { userIds, groupIds, machineIdentityIds, emails }: TAgentVaultMemberIds & { emails?: string[] },
    orgId: string
  ) => {
    const byKey = new Map<string, TAgentVaultNamedActor>();
    const add = (type: AgentVaultMemberType, id: string, identifier: string) => {
      const key = `${type}:${id}`;
      if (!byKey.has(key)) byKey.set(key, { type, id, identifier });
    };

    userIds.forEach((id) => add(AgentVaultMemberType.User, id, id));
    groupIds.forEach((id) => add(AgentVaultMemberType.Group, id, id));
    machineIdentityIds.forEach((id) => add(AgentVaultMemberType.MachineIdentity, id, id));

    if (emails?.length) {
      const usersByEmail = await userDAL.find({ $in: { username: emails } });
      const userByEmail = new Map(usersByEmail.map((user) => [user.username, user]));

      // The invite this accompanies resolves IdP identifiers through SSO aliases, so this half has to as well.
      const unmatched = emails.filter((email) => !userByEmail.has(email));
      if (unmatched.length) {
        const org = await orgDAL.findById(orgId);
        const { resolved, ambiguousIdentifiers } = await federatedAccountService.queryOrgMemberAccounts({
          identifiers: unmatched,
          orgId,
          rootOrgId: org?.rootOrgId
        });

        if (ambiguousIdentifiers.length) {
          throw new BadRequestError({
            message: `Identifier(s) ${ambiguousIdentifiers
              .map((el) => `'${el}'`)
              .join(
                ", "
              )} match more than one SSO account in this organization. Use the user's email address instead, or contact support to resolve the duplicate.`
          });
        }

        resolved.forEach((user, identifier) => userByEmail.set(identifier, user));
      }

      const unresolved = emails.filter((email) => !userByEmail.has(email));
      if (unresolved.length) {
        throw new BadRequestError({
          message: `Cannot add ${unresolved
            .map((el) => `'${el}'`)
            .join(", ")} to this project because they are not a member of this organization. Invite them first.`
        });
      }

      emails.forEach((email) => add(AgentVaultMemberType.User, userByEmail.get(email)!.id, email));
    }

    return [...byKey.values()];
  };

  const resolveActorNames = (actors: TAgentVaultActorRef[]) =>
    resolveAgentVaultActorNames({ userDAL, groupDAL, machineIdentityService }, actors);

  // resolveSession refuses an actor with no active org membership, so one added without it could never mint.
  // Users and identities need an active row of their own or an active group into the org. Reconcile revokes
  // the membership if that group path goes.
  const assertActorsAreAddable = async (actors: TAgentVaultNamedActor[], orgId: string, projectId: string) => {
    const groupIds = named(actors, AgentVaultMemberType.Group);
    const machineIdentityIds = named(actors, AgentVaultMemberType.MachineIdentity);
    const userIds = named(actors, AgentVaultMemberType.User);

    // An org reaches a group or an identity through an org-scope membership row, not by owning the row:
    // that is how a sub-org is given one of its parent's, and how the generic project membership path
    // decides the same question. Reading orgId off the group or identity refuses every linked one.
    const orgScoped = (column: TAgentVaultActorColumn, ids: string[]) =>
      ids.length
        ? membershipDAL.find({ scope: AccessScope.Organization, scopeOrgId: orgId, $in: { [column]: ids } })
        : [];

    const [groupMemberships, identityMemberships, userMemberships, identities, withActiveOrgAccess] = await Promise.all(
      [
        orgScoped("actorGroupId", groupIds),
        orgScoped("actorIdentityId", machineIdentityIds),
        orgScoped("actorUserId", userIds),
        machineIdentityIds.length ? machineIdentityService.findByIds(machineIdentityIds) : [],
        orgDAL.findActorsWithActiveOrgAccess({ orgId, userIds, identityIds: machineIdentityIds })
      ]
    );

    const activeIds = (memberships: TMemberships[], column: TAgentVaultActorColumn) =>
      new Set(memberships.filter((membership) => membership.isActive).map((membership) => membership[column]));

    const userMemberIds = withActiveOrgAccess.userIds;
    const identityMemberIds = withActiveOrgAccess.identityIds;

    // Active, so a deactivated group cannot be restored to Agent Vault by adding it again.
    const foundGroups = activeIds(groupMemberships, "actorGroupId");
    const missingGroups = groupIds.filter((id) => !foundGroups.has(id));
    if (missingGroups.length) {
      throw new NotFoundError({ message: `Group(s) ${missingGroups.map((el) => `'${el}'`).join(", ")} not found` });
    }

    // Keyed on the membership, so an identity in another org stays a 404 rather than reaching the
    // active-member check below, which would confirm it exists.
    const foundIdentities = new Set([
      ...identityMemberships.map((membership) => membership.actorIdentityId),
      ...identityMemberIds
    ]);
    const identityById = new Map(identities.map((identity) => [identity.id, identity]));
    const missingIdentities = machineIdentityIds.filter((id) => !foundIdentities.has(id));
    if (missingIdentities.length) {
      throw new NotFoundError({
        message: `Machine identity(s) ${missingIdentities.map((el) => `'${el}'`).join(", ")} not found`
      });
    }

    // An identity created inside another product still carries an org-scope NoAccess membership, so the
    // org check below passes for it. Only Agent Vault's own identities and unscoped org ones belong here.
    const foreign = machineIdentityIds.filter((id) => {
      const projectOfIdentity = identityById.get(id)?.projectId;
      return projectOfIdentity && projectOfIdentity !== projectId;
    });
    if (foreign.length) {
      throw new BadRequestError({
        message: `Machine identity(s) ${foreign
          .map((el) => `'${el}'`)
          .join(", ")} belong to another project and cannot be given access to this project`
      });
    }

    // Status is not required: an org invite that has not been accepted still gets project access
    // everywhere else on the platform, and resolveSession refuses the actor until it is. isActive is the
    // real gate, so a deactivated member is still refused.
    //
    // The two refusals are separated because the remedy differs, and this runs on a role change as well as
    // an add, so neither message may name one of them.
    const deactivated: TAgentVaultNamedActor[] = [];
    const strangers: TAgentVaultNamedActor[] = [];
    actors.forEach((actor) => {
      const isUser = actor.type === AgentVaultMemberType.User;
      if (!isUser && actor.type !== AgentVaultMemberType.MachineIdentity) return;
      if ((isUser ? userMemberIds : identityMemberIds).has(actor.id)) return;

      const column = isUser ? "actorUserId" : "actorIdentityId";
      const hasRow = (isUser ? userMemberships : identityMemberships).some((row) => row[column] === actor.id);
      (hasRow ? deactivated : strangers).push(actor);
    });

    if (deactivated.length || strangers.length) {
      // Names only for the deactivated, who are in this org. The lookup is not org-scoped, so resolving a
      // stranger would hand back another tenant's email, and tell a real id apart from a made-up one.
      const nameByKey = await resolveActorNames(deactivated);
      const listOf = (refused: TAgentVaultNamedActor[]) =>
        refused.map((actor) => `'${nameByKey.get(actorKey(actor))?.name ?? actor.identifier}'`).join(", ");

      // Both, when a batch holds both: fixing one and retrying to discover the other is a wasted round
      // trip, and a bulk change is where that hurts.
      const reasons: string[] = [];
      if (deactivated.length) {
        const one = deactivated.length === 1;
        reasons.push(
          `${listOf(deactivated)} ${one ? "is" : "are"} deactivated in this organization. Reactivate ${
            one ? "them" : "those members"
          } before changing their Agent Vault access.`
        );
      }
      if (strangers.length) {
        reasons.push(
          `${listOf(strangers)} ${
            strangers.length === 1 ? "is not a member" : "are not members"
          } of this organization. Invite them to the organization first.`
        );
      }

      throw new BadRequestError({ message: reasons.join(" ") });
    }
  };

  const findMembershipsForActors = async (projectId: string, actors: TAgentVaultActorRef[], tx?: Knex) => {
    const byActor = new Map<string, TMemberships>();

    await Promise.all(
      ALL_ACTOR_TYPES.map(async (type) => {
        const ids = named(actors, type);
        if (!ids.length) return;
        const rows = await membershipDAL.find(
          {
            scope: AccessScope.Project,
            scopeProjectId: projectId,
            $in: { [AGENT_VAULT_ACTOR_COLUMN[type]]: ids }
          },
          { tx }
        );
        rows.forEach((row) => {
          const id = row[AGENT_VAULT_ACTOR_COLUMN[type]];
          if (id) byActor.set(`${type}:${id}`, row);
        });
      })
    );

    return byActor;
  };

  // Giving a member a role, or changing or removing the one they hold, takes assign-role on that kind of member, and on
  // the legacy privilege system every permission of each role involved. The change actions alone would let a role that
  // only manages identities add or promote an Agent Vault admin.
  const assertRoleBoundary = async ({
    projectId,
    permission,
    entries,
    baseMessage
  }: {
    projectId: string;
    permission: ProjectPermission;
    entries: { actor: TAgentVaultActorRef; roles: string[] }[];
    baseMessage: string;
  }) => {
    if (!entries.length) return;
    const slugs = [...new Set(entries.flatMap(({ roles }) => roles))].filter(roleNeedsPrivilegeBoundary);
    const [roleAbilities, names] = await Promise.all([
      slugs.length ? projectPermissionService.getProjectPermissionByRoles({ projectId, roles: slugs }) : [],
      resolveActorNames(entries.map(({ actor }) => actor))
    ]);
    const abilityOf = new Map(roleAbilities.map((el) => [el.role?.slug, el]));

    entries.forEach(({ actor, roles }) => {
      const op = ROLE_ASSIGNMENT[actor.type];
      permission.assertBounds({
        actions: [...op.actions],
        subject: op.subject,
        fields: op.fields(actor.id, names.get(actorKey(actor))),
        targets: roles.flatMap((role) => {
          const ability = abilityOf.get(role);
          return ability ? [{ permission: ability.permission, roleSlug: ability.role?.slug }] : [];
        }),
        message: baseMessage
      });
    });
  };

  // Outside the write's tx: the boundary check reads roles, and the write re-reads them under lock.
  const currentRolesOf = async (projectId: string, actors: TAgentVaultActorRef[]) => {
    const memberships = await findMembershipsForActors(projectId, actors);
    const membershipIds = [...memberships.values()].map((membership) => membership.id);
    const roles = membershipIds.length ? await membershipRoleDAL.find({ $in: { membershipId: membershipIds } }) : [];
    return actors.flatMap((actor) => {
      const membership = memberships.get(actorKey(actor));
      if (!membership) return [];
      return [
        {
          actor,
          roles: roles.filter((role) => role.membershipId === membership.id).map((role) => role.role)
        }
      ];
    });
  };

  const addProductMembers = async ({
    projectId,
    role,
    ctx,
    emails,
    usernames = [],
    ...ids
  }: TAddAgentVaultProductMembersDTO): TAgentVaultMemberWriteResult<TAgentVaultWrittenMember> => {
    const permission = await checkCanChangeMembers(
      projectId,
      ctx,
      "add",
      memberTypesOf({ ...ids, emails: [...emails, ...usernames] })
    );
    assertValidRole(role);

    // A username is matched the same way as an email, by the user's username and then their SSO aliases.
    const actors = await resolveNamedActors({ ...ids, emails: [...emails, ...usernames] }, ctx.org.id);
    await assertActorsAreAddable(actors, ctx.org.id, projectId);
    await assertRoleBoundary({
      projectId,
      permission,
      entries: actors.map((actor) => ({ actor, roles: [role] })),
      baseMessage: "Failed to add the member with this role"
    });

    const nameByKey = await resolveActorNames(actors);

    const written = await membershipDAL.transaction(async (tx) => {
      const existing = await findMembershipsForActors(projectId, actors, tx);
      const skipped = actors.filter((actor) => existing.has(actorKey(actor)));
      const toCreate = actors.filter((actor) => !existing.has(actorKey(actor)));
      if (!toCreate.length) return { created: [], skipped };

      await lockAndAssertActiveOrgAccess(
        {
          orgDAL,
          orgId: ctx.org.id,
          userIds: named(toCreate, AgentVaultMemberType.User),
          identityIds: named(toCreate, AgentVaultMemberType.MachineIdentity)
        },
        tx
      );

      const memberships = await membershipDAL.insertMany(
        toCreate.map((actor) => ({
          scope: AccessScope.Project,
          scopeOrgId: ctx.org.id,
          scopeProjectId: projectId,
          [AGENT_VAULT_ACTOR_COLUMN[actor.type]]: actor.id,
          isActive: true
        })),
        tx
      );

      await membershipRoleDAL.insertMany(
        memberships.map((membership) => ({ membershipId: membership.id, role })),
        tx
      );

      const addedUserIds = named(toCreate, AgentVaultMemberType.User);
      if (addedUserIds.length) {
        await projectAccessRequestDAL.delete({ projectId, $in: { requesterUserId: addedUserIds } }, tx);
      }

      const membershipByActor = new Map(
        memberships.map((membership) => {
          const type = ALL_ACTOR_TYPES.find((el) => membership[AGENT_VAULT_ACTOR_COLUMN[el]])!;
          return [`${type}:${membership[AGENT_VAULT_ACTOR_COLUMN[type]]!}`, membership];
        })
      );

      return {
        created: toCreate.map((actor) => {
          const membership = membershipByActor.get(actorKey(actor))!;
          return {
            type: actor.type,
            id: actor.id,
            role,
            addedAt: membership.createdAt,
            actorName: nameByKey.get(actorKey(actor))
          };
        }),
        skipped
      };
    });

    return { members: written.created, skipped: written.skipped };
  };

  const updateProductMemberRoles = async ({
    projectId,
    role,
    ctx,
    ...ids
  }: TUpdateAgentVaultProductMembersDTO): TAgentVaultMemberWriteResult<TAgentVaultWrittenMember> => {
    const permission = await checkCanChangeMembers(projectId, ctx, "edit", memberTypesOf(ids));
    assertValidRole(role);

    const actors = await resolveNamedActors({ ...ids, emails: [] }, ctx.org.id);

    if (actors.some((actor) => isSelf(actor, ctx))) {
      throw new ForbiddenRequestError({ message: "You cannot change your own role" });
    }

    await assertRoleBoundary({
      projectId,
      permission,
      entries: await currentRolesOf(projectId, actors),
      baseMessage: "Failed to change the role of a more privileged member"
    });
    await assertRoleBoundary({
      projectId,
      permission,
      entries: actors.map((actor) => ({ actor, roles: [role] })),
      baseMessage: "Failed to give the member this role"
    });

    // Promotion only: a deactivated member must not be made an admin, but taking admin away from one has
    // to work without reactivating them first.
    if (role === ProjectMembershipRole.Admin) {
      await assertActorsAreAddable(actors, ctx.org.id, projectId);
    }

    const nameByKey = await resolveActorNames(actors);

    const written = await membershipDAL.transaction(async (tx) => {
      // Before the roles are read, not only around the admin count: two changes for one member that both
      // read the old role would each insert their own, leaving the member with two roles.
      await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.LastAdminGuard("project", projectId)]);
      const existing = await findMembershipsForActors(projectId, actors, tx);
      const held = actors.filter((actor) => existing.has(actorKey(actor)));
      const heldMembershipIds = held.map((actor) => existing.get(actorKey(actor))!.id);

      const currentRoles = heldMembershipIds.length
        ? await membershipRoleDAL.find({ $in: { membershipId: heldMembershipIds } }, { tx })
        : [];
      const alreadyInRole = new Set(
        heldMembershipIds.filter((membershipId) => {
          const roles = currentRoles.filter((el) => el.membershipId === membershipId);
          return roles.length === 1 && roles[0].role === role;
        })
      );

      // Skipped covers both a non-member and a member already in the role, so neither writes an audit event.
      const toChange = held.filter((actor) => !alreadyInRole.has(existing.get(actorKey(actor))!.id));
      const skipped = actors.filter((actor) => !toChange.includes(actor));
      if (!toChange.length) return { updated: [], skipped };

      const membershipIds = toChange.map((actor) => existing.get(actorKey(actor))!.id);

      // One check for the whole batch: per actor, two admins each pass on the other still standing.
      if (role !== ProjectMembershipRole.Admin) {
        await assertWillRetainProjectAdmin({
          scopeProjectId: projectId,
          excludeMembershipIds: membershipIds,
          refusal: "This project must keep at least one admin",
          tx
        });
      }

      await membershipRoleDAL.delete({ $in: { membershipId: membershipIds } }, tx);
      await membershipRoleDAL.insertMany(
        membershipIds.map((membershipId) => ({ membershipId, role })),
        tx
      );

      // A demoted admin no longer reaches the bundles they hold no grant on, so what they saved there goes.
      if (!AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE.includes(role)) {
        await clearPersonalValuesAfterRevoke(
          { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
          {
            projectId,
            userIds: named(toChange, AgentVaultMemberType.User),
            identityIds: named(toChange, AgentVaultMemberType.MachineIdentity),
            groupIds: named(toChange, AgentVaultMemberType.Group)
          },
          tx
        );
      }

      return {
        updated: toChange.map((actor) => ({
          type: actor.type,
          id: actor.id,
          role,
          addedAt: existing.get(actorKey(actor))!.createdAt,
          actorName: nameByKey.get(actorKey(actor))
        })),
        skipped
      };
    });

    return { members: written.updated, skipped: written.skipped };
  };

  const revokeProductMembers = async ({
    projectId,
    ctx,
    ...ids
  }: TRevokeAgentVaultProductMembersDTO): TAgentVaultMemberWriteResult<TAgentVaultAuditedActor> => {
    const permission = await checkCanChangeMembers(projectId, ctx, "remove", memberTypesOf(ids));

    const actors = await resolveNamedActors({ ...ids, emails: [] }, ctx.org.id);

    // Naming yourself is a mistake, not a no-op: skipping it would let an admin believe they had left.
    if (actors.some((actor) => isSelf(actor, ctx))) {
      throw new ForbiddenRequestError({ message: "You cannot remove your own access" });
    }

    await assertRoleBoundary({
      projectId,
      permission,
      entries: await currentRolesOf(projectId, actors),
      baseMessage: "Failed to remove a more privileged member"
    });

    // An identity scoped to this project exists only to be an Agent Vault member. Detaching it would leave
    // a live identity no screen can reach: this tab lists by membership, and the org list hides scoped ones.
    const machineIdentityIds = named(actors, AgentVaultMemberType.MachineIdentity);
    if (machineIdentityIds.length) {
      const owned = (await machineIdentityService.findByIds(machineIdentityIds))
        .filter((identity) => identity.projectId === projectId)
        .map((el) => el.id);
      if (owned.length) {
        throw new BadRequestError({
          message: `Machine identity(s) ${owned
            .map((el) => `'${el}'`)
            .join(", ")} are managed by Agent Vault. Delete the identity instead of removing its access`
        });
      }
    }

    const nameByKey = await resolveActorNames(actors);

    const written = await membershipDAL.transaction(async (tx) => {
      const existing = await findMembershipsForActors(projectId, actors, tx);
      const skipped = actors.filter((actor) => !existing.has(actorKey(actor)));
      const held = actors.filter((actor) => existing.has(actorKey(actor)));
      if (!held.length) return { removed: [], skipped, revoked: [] };

      const membershipIds = held.map((actor) => existing.get(actorKey(actor))!.id);

      // One check for the whole batch: per actor, two admins each pass on the other still standing.
      await assertWillRetainProjectAdmin({
        scopeProjectId: projectId,
        excludeMembershipIds: membershipIds,
        refusal: "This project must keep at least one admin",
        tx
      });

      // In id order before anything is deleted, the order a delegation save takes them in. A multi-row delete takes
      // its rows in whatever order its plan reads them, so without this the two could each hold a row the other wants.
      await lockMembershipsById(membershipIds, tx);

      const removedGrants = await Promise.all(
        ALL_ACTOR_TYPES.map(async (type) => {
          const typeIds = named(held, type);
          if (!typeIds.length) return [];
          return membershipDAL.delete(
            {
              scope: RESOURCE_SCOPE,
              scopeProjectId: projectId,
              $in: { scopeResourceType: AGENT_VAULT_GRANT_RESOURCE_TYPES, [AGENT_VAULT_ACTOR_COLUMN[type]]: typeIds }
            },
            tx
          );
        })
      );
      const bundleGrantIds = removedGrants
        .flat()
        .flatMap((grant) => (grant.scopeResourceType === ResourceType.AgentVaultAccessBundle ? [grant.id] : []));
      const revoked = bundleGrantIds.length ? await agentVaultGitHubService.revokeForGrants(bundleGrantIds, tx) : [];

      // membership_roles and the delegation rows cascade on the membership FK, so the roles go with these rows, as do
      // an identity's delegation and the users and groups a delegation names.
      await membershipDAL.delete({ $in: { id: membershipIds } }, tx);

      // Their grants went above. Their own variables stay, as they would if they only lost a grant.
      await clearPersonalValuesAfterRevoke(
        { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
        {
          projectId,
          userIds: named(held, AgentVaultMemberType.User),
          identityIds: named(held, AgentVaultMemberType.MachineIdentity),
          groupIds: named(held, AgentVaultMemberType.Group)
        },
        tx
      );

      return {
        removed: held.map((actor) => ({
          type: actor.type,
          id: actor.id,
          actorName: nameByKey.get(actorKey(actor))
        })),
        skipped,
        revoked
      };
    });

    await Promise.all(written.revoked.map((id) => agentVaultGitHubService.revokeSessionCredential(id)));
    return { members: written.removed, skipped: written.skipped };
  };
  return {
    listProductMembers,
    listAvailableProductMembers,
    addProductMembers,
    updateProductMemberRoles,
    revokeProductMembers
  };
};
