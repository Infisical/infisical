import { type TActorContext, TPrincipalActor } from "@app/domains/lib/actor-context";
import { ProjectPermission } from "@app/domains/platform/projects/ce/module";

import {
  AgentVaultAccessState,
  AgentVaultFreeUsageThreshold,
  TAgentVaultAccessJSON,
  TAgentVaultFreeUsageJSON
} from "../models/agent-vault-access-state";

// Agent Vault billing is EE (ee/), so other code reaches it only through these types.
export type TAgentVaultAccessDecision = {
  readonly allowed: boolean;
  readonly state: AgentVaultAccessState;
  readonly freeUsage: TAgentVaultFreeUsageJSON | null;
  readonly warn: boolean;
  // Throws a RuleViolationError named AgentVaultFreeLimitReached, which the CLI keys on.
  assertAllowed(): void;
  toJSON(): TAgentVaultAccessJSON;
};

export type TAgentVaultAccessService = {
  // For calls the proxy makes on every poll: reads the free count only when the plan says no.
  assertCanBroker(orgId: string): Promise<void>;
  // For the UI. Reads only.
  getAccess(orgId: string): Promise<TAgentVaultAccessDecision>;
};

export type TRecordProxyUsageInput = {
  orgId: string;
  reportId: string;
  endedAt: Date;
  brokered: number;
};

// A free-tier root org's count at or past a notice threshold this month, with no notice sent yet. Whoever is handed
// one holds a short lock on it and must call `completeNotice` once the notice is delivered, or `releaseNotice` if it
// failed, so a later report retries.
export type TAgentVaultFreeUsageCrossing = {
  rootOrgId: string;
  threshold: AgentVaultFreeUsageThreshold;
  // The threshold as a whole percent of the free requests.
  percent: number;
  // YYYY-MM, UTC.
  month: string;
  limit: number;
  resetsAt: Date;
};

export type TAgentVaultUsageService = {
  recordProxyUsage(input: TRecordProxyUsageInput): Promise<TAgentVaultFreeUsageCrossing[]>;
  completeNotice(crossing: TAgentVaultFreeUsageCrossing): Promise<void>;
  releaseNotice(crossing: TAgentVaultFreeUsageCrossing): Promise<void>;
};

export type TGetAccessBundlePermissionInput = {
  actor: TActorContext;
  projectId: string;
};

export type TAgentVaultPermission = {
  permission: ProjectPermission;
};

// What an actor reaches: bundles, plus services and skills granted on themselves rather than through a bundle. All
// three are null together, for a role that reaches every bundle and with it every service and skill.
export type TAgentVaultReach = {
  // null means every bundle.
  accessBundleIds: string[] | null;
  // Granted on the service or skill itself, directly or via a group. Services and skills in a reached bundle aren't
  // listed here.
  grantedServiceIds: string[] | null;
  grantedSkillIds: string[] | null;
};

export type TAgentVaultReachability = TAgentVaultPermission &
  TAgentVaultReach & {
    // The built-in admin reaches every bundle without a grant.
    reachesEveryBundle: boolean;
  };

export type TAgentVaultGrantedReachability = TAgentVaultReachability & {
  // Granted directly or via a group, regardless of role. This is what "mine" means for an actor that reaches
  // every bundle.
  grantedAccessBundleIds: string[];
  // The service and skill grants themselves, regardless of role, for the same reason.
  heldServiceIds: string[];
  heldSkillIds: string[];
};

// Bundle reach is a filter the services apply, not a CASL condition (conditions only interpolate identity.id,
// username and metadata).
export type TAccessBundlePermissionService = {
  // Refuses a project of another type and a non-member.
  getAgentVaultPermission(input: TGetAccessBundlePermissionInput): Promise<TAgentVaultPermission>;
  // Actors that aren't a user or identity reach no bundles.
  getAccessBundlePermission(input: TGetAccessBundlePermissionInput): Promise<TAgentVaultReachability>;
  getGrantedAccessBundlePermission(input: TGetAccessBundlePermissionInput): Promise<TAgentVaultGrantedReachability>;
  // Only pass groups holding a live role in the project, a group's grants count only while it does.
  findReachableAccessBundleIds(input: {
    projectId: string;
    actor: TPrincipalActor;
    groupIds: string[];
  }): Promise<string[]>;
  // null means every one, so a null side just returns the other one. Works on any ids: bundles, services or skills.
  intersectAccessBundleIds(a: string[] | null, b: string[] | null): string[] | null;
  // What a session on a user's behalf reaches: each kind intersected on its own, so a service needs a grant on the
  // service for both, or a bundle both reach. A service each reaches another way doesn't count, because a bundle's
  // overrides apply only through that bundle.
  intersectReach(a: TAgentVaultReach, b: TAgentVaultReach): TAgentVaultReach;
};
