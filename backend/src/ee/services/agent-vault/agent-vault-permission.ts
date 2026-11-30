import { MongoAbility, subject as caslSubject } from "@casl/ability";
import { Knex } from "knex";

import type { TAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermission,
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultServiceActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { delegatedOauthOf, TUserPrincipal } from "@app/lib/auth/principal";
import { TIdentityDALFactory } from "@app/services/identity/identity-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import type { TAgentVaultServiceDALFactory } from "../agent-vault-access-bundle/agent-vault-service-dal";
import type { TAgentVaultSkillBundleDALFactory } from "../agent-vault-skill/agent-vault-skill-bundle-dal";
import { TAgentVaultReachDALFactory } from "./agent-vault-reach-dal";

// The rule-reading helpers need only the rules, so they also take a permission built from a group's roles.
type TAgentVaultRules = Permission<ProjectPermissionSet>;
type TAgentVaultCheck = Parameters<TAgentVaultRules["can"]>[0];

// The rule-reading helpers below need CASL's rule lists, which the permission keeps behind toAbility.
const abilityOf = (permission: TAgentVaultRules) => permission.toAbility() as unknown as MongoAbility;

export type TAgentVaultGrantActor = {
  type: ActorType.USER | ActorType.IDENTITY;
  id: string;
};

export type TAgentVaultPermission = {
  permission: ProjectPermission;
};

/**
 * What an actor can put in a session, from their roles. Each list is null when it covers every one in the project,
 * including those created later.
 *
 * - `accessBundleIds`: the bundles they can use. A session can carry one, and name its services and skills one by one.
 * - `serviceIds` / `skillIds`: the ones they can use directly, whether or not a bundle holds them. A usable bundle
 *   gives everything it holds besides, whatever a role says on the item: a deny on an item only stops its direct use.
 */
export type TAgentVaultReach = {
  accessBundleIds: string[] | null;
  serviceIds: string[] | null;
  skillIds: string[] | null;
};

export type TAgentVaultReachability = TAgentVaultPermission & TAgentVaultReach;

export type TAgentVaultReachDep = Pick<
  TAgentVaultReachDALFactory,
  "findAccessBundleIds" | "findServiceIds" | "findSkillIds"
>;

type TPermissionDep = Pick<TAccessBundlePermissionService, "getAgentVaultPermission">;

export const REACHES_NOTHING: TAgentVaultReach = { accessBundleIds: [], serviceIds: [], skillIds: [] };

// Postgres matches a uuid in any case, but CASL compares condition values exactly, and roles store ids in lowercase. An
// id from a request can arrive in capitals, so a subject built from one is lowercased, or it would slip past a rule
// that denies that id.
export const agentVaultAccessBundleSubject = (accessBundleId: string) => ({
  subject: ProjectPermissionSub.AgentVaultAccessBundles as const,
  fields: { accessBundleId: accessBundleId.toLowerCase() }
});

export const agentVaultServiceSubject = (serviceId: string) => ({
  subject: ProjectPermissionSub.AgentVaultServices as const,
  fields: { serviceId: serviceId.toLowerCase() }
});

export const agentVaultSkillSubject = (skillId: string) => ({
  subject: ProjectPermissionSub.AgentVaultSkills as const,
  fields: { skillId: skillId.toLowerCase() }
});

// A session's subject is who started it, null once that user or identity is deleted.
export const agentVaultSessionSubject = (actorId: string | null) => ({
  subject: ProjectPermissionSub.AgentVaultSessions as const,
  fields: { actorId: actorId?.toLowerCase() ?? null }
});

// A session started on a user's behalf is the machine identity's alone, so it is never the user's own session.
export const agentVaultSessionActorIdOf = (session: { userId?: string | null; identityId?: string | null }) =>
  session.userId ?? session.identityId ?? null;

// Stands in for every actor but the caller. A rule can name whose sessions it covers only as the caller ($eq) or
// everyone else ($ne), so any other actor's session is decided the same way as this id's.
const ANOTHER_ACTOR_ID = "00000000-0000-0000-0000-000000000000";

// A session started by someone other than the caller, for a check that isn't about one session.
export const agentVaultOtherActorSessionSubject = () => agentVaultSessionSubject(ANOTHER_ACTOR_ID);

export type TAgentVaultSessionReach = { own: boolean; others: boolean };

// Whose sessions an action reaches for the caller: the ones they started, everyone else's, both or neither.
export const agentVaultSessionReachOf = (
  permission: TAgentVaultRules,
  action: ProjectPermissionAgentVaultSessionActions,
  callerId: string
): TAgentVaultSessionReach => ({
  own: permission.can({ action, ...agentVaultSessionSubject(callerId) }),
  others: permission.can({ action, ...agentVaultOtherActorSessionSubject() })
});

// A bundle gives everything it holds whatever a role says on the item, so a deny on a service or skill only stops it
// being named on its own. True when a role explicitly denies `use` on this one.
export const deniesUseOnItsOwn = (permission: TAgentVaultRules, kind: "service" | "skill", id: string) => {
  const { subject: subjectType, fields } =
    kind === "service" ? agentVaultServiceSubject(id) : agentVaultSkillSubject(id);
  return Boolean(abilityOf(permission).relevantRuleFor("use", caslSubject(subjectType, { ...fields }))?.inverted);
};

// rulesFor's typing pairs each subject with its own actions; the action here is checked by the callers.
const rulesOf = (permission: TAgentVaultRules, action: string, subjectType: ProjectPermissionSub) =>
  abilityOf(permission).rulesFor(action, subjectType);

/**
 * The ids a session can name on their own: those no namer's roles deny using directly, as mint checks
 * (`deniesUseOnItsOwn`). Null is every one in the project, loaded only when some role denies one of them.
 */
export const withoutDeniedOnItsOwn = async (
  permissions: TAgentVaultRules[],
  kind: "service" | "skill",
  ids: string[] | null,
  loadAllIds: () => Promise<string[]>
): Promise<string[] | null> => {
  const subjectType =
    kind === "service" ? ProjectPermissionSub.AgentVaultServices : ProjectPermissionSub.AgentVaultSkills;
  const anyDeny = permissions.some((permission) =>
    rulesOf(permission, ProjectPermissionAgentVaultServiceActions.Use, subjectType).some((rule) => rule.inverted)
  );
  if (!anyDeny) return ids;
  const candidates = ids ?? (await loadAllIds());
  return candidates.filter((id) => !permissions.some((permission) => deniesUseOnItsOwn(permission, kind, id)));
};

// Whether the rules for this action cover every id without checking one: an unconditioned allow and no deny. CASL
// keeps the last matching rule, so any deny among them can take an id back and the ids have to be checked one by one.
const coverageOf = (permission: TAgentVaultRules, action: string, subjectType: ProjectPermissionSub) => {
  const rules = rulesOf(permission, action, subjectType);
  if (!rules.some((rule) => !rule.inverted)) return "none" as const;
  if (rules.every((rule) => !rule.inverted) && rules.some((rule) => !rule.conditions)) return "all" as const;
  return "some" as const;
};

type TIdCondition = string | { $eq?: string; $in?: string[] } | undefined;

// Every id a rule mentions (a bare id, `$eq` or `$in`), or null when it isn't limited to named ids, as an unconditioned
// rule isn't. A condition with both `$eq` and `$in` matches only ids in both, so this is a superset of what it allows:
// fine for choosing candidates to check, never for deciding them.
const idsMentionedBy = (rule: { conditions?: unknown }, field: string): string[] | null => {
  if (!rule.conditions) return null;
  const condition = (rule.conditions as Record<string, TIdCondition>)[field];
  if (typeof condition === "string") return [condition.toLowerCase()];
  if (!condition || Object.keys(condition).some((key) => key !== "$eq" && key !== "$in")) return null;
  return [...(condition.$eq ? [condition.$eq] : []), ...(condition.$in ?? [])].map((id) => id.toLowerCase());
};

// The ids a rule matches exactly, when it names them with a single operator; null otherwise, so the caller falls back
// to a CASL check per id.
const idsNamedBy = (rule: { conditions?: unknown }, field: string): string[] | null => {
  const condition = rule.conditions ? (rule.conditions as Record<string, TIdCondition>)[field] : undefined;
  if (condition && typeof condition === "object" && Object.keys(condition).length !== 1) return null;
  return idsMentionedBy(rule, field);
};

type TIdRules = { action: string; subjectType: ProjectPermissionSub; field: string };

/**
 * The candidates the permission allows for this action. A role can name thousands of ids, and a CASL check per id walks
 * every rule, so when each rule is unconditioned or names ids on the field alone, the rules are applied once in CASL's
 * own order (rulesFor lists the most relevant first, and the first rule that matches an id decides it). Anything else
 * falls back to a check per id.
 */
export const allowedAmong = (
  permission: TAgentVaultRules,
  { action, subjectType, field }: TIdRules,
  candidates: string[]
) => {
  const rules = rulesOf(permission, action, subjectType);
  const namedByRule = rules.map((rule) => (rule.conditions ? idsNamedBy(rule, field) : null));
  const isPlain = rules.every(
    (rule, index) =>
      !rule.fields &&
      (!rule.conditions || (Object.keys(rule.conditions as object).length === 1 && namedByRule[index] !== null))
  );
  if (!isPlain) {
    return candidates.filter((id) =>
      permission.can({ action, subject: subjectType, fields: { [field]: id } } as TAgentVaultCheck)
    );
  }
  const undecided = new Set(candidates);
  const allowed = new Set<string>();
  for (let index = 0; index < rules.length && undecided.size; index += 1) {
    const rule = rules[index];
    const matched = rule.conditions ? (namedByRule[index] ?? []).filter((id) => undecided.has(id)) : [...undecided];
    matched.forEach((id) => {
      undecided.delete(id);
      if (!rule.inverted) allowed.add(id);
    });
  }
  return candidates.filter((id) => allowed.has(id));
};

const idsAllowed = async (
  permission: TAgentVaultRules,
  {
    action,
    subjectType,
    field,
    loadIds
  }: TIdRules & {
    // Lists the candidates, only those among onlyIds when it is given.
    loadIds: (onlyIds?: string[]) => Promise<string[]>;
  }
): Promise<string[] | null> => {
  const coverage = coverageOf(permission, action, subjectType);
  if (coverage === "none") return [];
  if (coverage === "all") return null;
  // When every allow names its ids, no other id can pass, so only those are looked up.
  const named = rulesOf(permission, action, subjectType)
    .filter((rule) => !rule.inverted)
    .map((rule) => idsMentionedBy(rule, field));
  const ids = named.every((namedIds) => namedIds !== null)
    ? await loadIds([...new Set(named.flatMap((namedIds) => namedIds ?? []))])
    : await loadIds();
  return allowedAmong(permission, { action, subjectType, field }, ids);
};

// The machine identities a member list may show, null for every one: a role can limit identity read to some
// identities, and the platform's own identity list filters by the same check. loadIds lists the candidates.
export const readableIdentityIdsOf = (permission: TAgentVaultRules, loadIds: () => Promise<string[]>) =>
  idsAllowed(permission, {
    action: ProjectPermissionIdentityActions.Read,
    subjectType: ProjectPermissionSub.Identity,
    field: "identityId",
    loadIds: () => loadIds()
  });

const BUNDLE_USE: TIdRules = {
  action: ProjectPermissionAgentVaultAccessBundleActions.Use,
  subjectType: ProjectPermissionSub.AgentVaultAccessBundles,
  field: "accessBundleId"
};
const SERVICE_USE: TIdRules = {
  action: ProjectPermissionAgentVaultServiceActions.Use,
  subjectType: ProjectPermissionSub.AgentVaultServices,
  field: "serviceId"
};
const SKILL_USE: TIdRules = {
  action: ProjectPermissionAgentVaultSkillActions.Use,
  subjectType: ProjectPermissionSub.AgentVaultSkills,
  field: "skillId"
};

// Which of the reach's lists to work out. One left out reaches nothing, for a caller that never reads it.
export type TAgentVaultReachKinds = { services?: boolean; skills?: boolean };

/**
 * The reach a permission gives in a project. Works on any actor's permission, so a session owner's, an on-behalf-of
 * user's and a group's are all worked out the same way.
 */
export const reachOf = async (
  permission: TAgentVaultRules,
  { agentVaultReachDAL }: { agentVaultReachDAL: TAgentVaultReachDep },
  projectId: string,
  tx?: Knex,
  { services = true, skills = true }: TAgentVaultReachKinds = {}
): Promise<TAgentVaultReach> => {
  const [accessBundleIds, serviceIds, skillIds] = await Promise.all([
    idsAllowed(permission, {
      ...BUNDLE_USE,
      loadIds: (onlyIds) => agentVaultReachDAL.findAccessBundleIds(projectId, tx, onlyIds)
    }),
    services
      ? idsAllowed(permission, {
          ...SERVICE_USE,
          loadIds: (onlyIds) => agentVaultReachDAL.findServiceIds(projectId, tx, onlyIds)
        })
      : [],
    skills
      ? idsAllowed(permission, {
          ...SKILL_USE,
          loadIds: (onlyIds) => agentVaultReachDAL.findSkillIds(projectId, tx, onlyIds)
        })
      : []
  ]);
  return { accessBundleIds, serviceIds, skillIds };
};

/**
 * The ids the allow rules for this action pick out one by one (a bare id, `$eq` or `$in`), less any a deny takes back.
 * Unlike reachOf, a rule that covers every id picks out none, so it tells what a role gives its holder by name from
 * what it gives them along with everything else.
 */
export const idsPickedOutFor = (permission: TAgentVaultRules, rules: TIdRules) => {
  const picked = new Set(
    rulesOf(permission, rules.action, rules.subjectType)
      .filter((rule) => !rule.inverted)
      .flatMap((rule) => idsMentionedBy(rule, rules.field) ?? [])
  );
  return allowedAmong(permission, rules, [...picked]);
};

/**
 * Whether the permission lets its holder use a service or skill that doesn't exist yet. A rule can name only ids that
 * exist, so for a new one only the rules without conditions count, and the first of those decides, as CASL lists an
 * action's rules most relevant first.
 */
export const canUseNewItem = (
  permission: TAgentVaultRules,
  subjectType: ProjectPermissionSub.AgentVaultServices | ProjectPermissionSub.AgentVaultSkills
) => {
  const decidingRule = rulesOf(permission, "use", subjectType).find((rule) => !rule.conditions);
  return Boolean(decidingRule && !decidingRule.inverted);
};

// null covers everything, so intersecting with it returns the other side unchanged.
export const intersectIds = (a: string[] | null, b: string[] | null): string[] | null => {
  if (a === null) return b;
  if (b === null) return a;
  const inB = new Set(b);
  return a.filter((id) => inB.has(id));
};

// A session on a user's behalf reaches only what both the user and the machine identity reach.
export const intersectReach = (a: TAgentVaultReach, b: TAgentVaultReach): TAgentVaultReach => ({
  accessBundleIds: intersectIds(a.accessBundleIds, b.accessBundleIds),
  serviceIds: intersectIds(a.serviceIds, b.serviceIds),
  skillIds: intersectIds(a.skillIds, b.skillIds)
});

export const unionWithin = (a: string[] | null, b: string[] | null): string[] | null =>
  a === null || b === null ? null : [...new Set([...a, ...b])];

// What a reach can use of one kind: the ids it uses directly, and every one its usable bundles hold.
const usableIds = async (direct: string[], loadThroughBundles: () => Promise<string[]>) => [
  ...new Set([...direct, ...(await loadThroughBundles())])
];

/**
 * The services a session can list: those used directly, and those a usable bundle holds.
 * Session creation checks names against it and the services list scopes itself to it, so the list offers exactly the
 * services a session accepts.
 */
export const usableServiceIdsOf = async (
  deps: {
    agentVaultServiceDAL: Pick<TAgentVaultServiceDALFactory, "findIdsInBundles">;
    agentVaultReachDAL: Pick<TAgentVaultReachDALFactory, "findServiceIdsInAnyBundle">;
  },
  reach: TAgentVaultReach,
  projectId: string
): Promise<string[] | null> => {
  if (reach.serviceIds === null) return null;
  return usableIds(reach.serviceIds, () =>
    reach.accessBundleIds === null
      ? deps.agentVaultReachDAL.findServiceIdsInAnyBundle(projectId)
      : deps.agentVaultServiceDAL.findIdsInBundles(reach.accessBundleIds)
  );
};

// The skills a session can list, the same rule as its services.
export const usableSkillIdsOf = async (
  deps: {
    agentVaultSkillBundleDAL: Pick<TAgentVaultSkillBundleDALFactory, "findSkillIdsInBundles">;
    agentVaultReachDAL: Pick<TAgentVaultReachDALFactory, "findSkillIdsInAnyBundle">;
  },
  reach: TAgentVaultReach,
  projectId: string
): Promise<string[] | null> => {
  if (reach.skillIds === null) return null;
  return usableIds(reach.skillIds, () =>
    reach.accessBundleIds === null
      ? deps.agentVaultReachDAL.findSkillIdsInAnyBundle(projectId)
      : deps.agentVaultSkillBundleDAL.findSkillIdsInBundles(reach.accessBundleIds)
  );
};

/**
 * The ids among these the permission lets the actor see: `read` on them, or `use`, since a session can't name what its
 * creator can't find. Services and skills a usable bundle holds are added by the callers that list them.
 */
export const visibleIdsOf = (
  permission: TAgentVaultRules,
  {
    subjectType,
    field,
    ids
  }: {
    subjectType:
      | ProjectPermissionSub.AgentVaultAccessBundles
      | ProjectPermissionSub.AgentVaultServices
      | ProjectPermissionSub.AgentVaultSkills;
    field: "accessBundleId" | "serviceId" | "skillId";
    ids: string[];
  }
) =>
  ids.filter((id) => {
    const target = { subject: subjectType, fields: { [field]: id } };
    return (
      permission.can({ action: "read", ...target } as TAgentVaultCheck) ||
      permission.can({ action: "use", ...target } as TAgentVaultCheck)
    );
  });

/**
 * The ids the actor can see, `read` or `use` on each, or null when either covers every one, including those created
 * later.
 */
export const visibleIdsWithin = async (
  permission: TAgentVaultRules,
  {
    subjectType,
    field,
    loadIds
  }: {
    subjectType:
      | ProjectPermissionSub.AgentVaultAccessBundles
      | ProjectPermissionSub.AgentVaultServices
      | ProjectPermissionSub.AgentVaultSkills;
    field: "accessBundleId" | "serviceId" | "skillId";
    loadIds: () => Promise<string[]>;
  }
): Promise<string[] | null> => {
  const coverage = [coverageOf(permission, "read", subjectType), coverageOf(permission, "use", subjectType)];
  if (coverage.includes("all")) return null;
  if (coverage.every((entry) => entry === "none")) return [];
  return visibleIdsOf(permission, { subjectType, field, ids: await loadIds() });
};

export const getAgentVaultPermission = (
  { accessBundlePermissionService }: { accessBundlePermissionService: TPermissionDep },
  { projectId, ctx }: { projectId: string; ctx: TActorContext }
): Promise<TAgentVaultPermission> => accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });

// A service-layer filter rather than a CASL condition on each query: SQL can't evaluate a role's rules, so the ids a
// role covers are worked out here and the queries filter on them.
export const getAgentVaultReachability = async (
  {
    accessBundlePermissionService,
    agentVaultReachDAL
  }: { accessBundlePermissionService: TPermissionDep; agentVaultReachDAL: TAgentVaultReachDep },
  { projectId, ctx }: { projectId: string; ctx: TActorContext },
  tx?: Knex
): Promise<TAgentVaultReachability> => {
  const { permission } = await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
  // Only a user or machine identity can hold a session.
  const { type } = ctx.principal;
  if (type !== ActorType.USER && type !== ActorType.IDENTITY) {
    return { ...REACHES_NOTHING, permission };
  }
  const reach = await reachOf(permission, { agentVaultReachDAL }, projectId, tx);
  return { ...reach, permission };
};

export const agentVaultUserPrincipal = (
  user: { id: string; username: string; email?: string | null; superAdmin?: boolean | null } | undefined,
  userId: string
): TUserPrincipal => ({
  type: ActorType.USER,
  id: userId,
  username: user?.username ?? "",
  email: user?.email ?? null,
  authMethod: null,
  isSuperAdmin: Boolean(user?.superAdmin)
});

// For checking another actor's access (session owner, user an identity acts for, member a delegation covers).
// Carries the requester's delegated OAuth scopes but never its assumed privilege, and no auth method (the session
// row stores none).
export const agentVaultActorContext = async (
  {
    actorContextService,
    userDAL,
    identityDAL
  }: {
    actorContextService: Pick<TActorContextService, "forPrincipal">;
    userDAL: Pick<TUserDALFactory, "findById">;
    identityDAL: Pick<TIdentityDALFactory, "findById">;
  },
  { actor, orgId, requester }: { actor: TAgentVaultGrantActor; orgId: string; requester?: TActorContext }
): Promise<TActorContext> => {
  const oauth = delegatedOauthOf(requester?.principal);
  if (actor.type === ActorType.USER) {
    const user = await userDAL.findById(actor.id);
    return actorContextService.forPrincipal({
      principal: { ...agentVaultUserPrincipal(user, actor.id), oauth },
      orgId
    });
  }
  const identity = await identityDAL.findById(actor.id);
  return actorContextService.forPrincipal({
    principal: { type: ActorType.IDENTITY, id: actor.id, name: identity?.name ?? "", isInstanceAdmin: false, oauth },
    orgId
  });
};
