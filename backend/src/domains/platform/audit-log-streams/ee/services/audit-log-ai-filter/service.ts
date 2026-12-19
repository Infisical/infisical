import { z } from "zod";

import { ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import type { TAiService } from "@app/domains/platform/ai/ce/module";
import type { EventType, UserAgentType } from "@app/domains/platform/audit-log/ce/module";
import {
  OrgPermissionAuditLogsActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  type TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAuditLogsActions,
  ProjectPermissionSub,
  type TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { canonicalizeSecretPath } from "@app/lib/fn";

import type { TOrgIdentitySearch, TOrgUserSearch, TProjectEnvironments, TProjectIdentitySearch } from "../dependencies";
import {
  AUDIT_LOG_AI_FILTER_SYSTEM_PROMPT,
  AUDIT_LOG_AI_FILTER_TOOL,
  buildAuditLogAiFilterPrompt,
  FILTERABLE_SECRET_EVENT_TYPES,
  resolveAuditLogAiTimeRange,
  type TAuditLogAiFilterScope
} from "./filter-prompt";

const MAX_ACTOR_MATCHES = 20;

type TNamedActorType = ActorType.USER | ActorType.IDENTITY;

type TActorCandidate = { id: string; name: string; keys: (string | null | undefined)[] };

export type TGenerateAuditLogFilterInput = {
  actor: TActorContext;
  prompt: string;
  projectId?: string;
  timezone: string;
  currentFilters: { property: string; value: string }[];
};

export type TGeneratedAuditLogFilter = {
  filter: {
    eventType: EventType[];
    actorType: ActorType | null;
    actor: string | null;
    userAgentType: UserAgentType | null;
    environment: string | null;
    secretPath: string | null;
    secretKey: string | null;
    certificate: string | null;
    startDate: string | null;
    endDate: string | null;
  };
  actorName: string | null;
  relativeTimeRange: string | null;
  refinesCurrentSearch: boolean;
};

export type TAuditLogAiFilterService = {
  // Turns a question in plain English into an audit log filter, using the org's AI model. Only the org's audit logs
  // and Secrets Management projects' can be asked about.
  generateFilter(input: TGenerateAuditLogFilterInput): Promise<TGeneratedAuditLogFilter>;
};

export type TAuditLogAiFilterServiceDeps = {
  aiService: Pick<TAiService, "generateStructuredOutput">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  projectEnvironments: TProjectEnvironments;
  orgUserSearch: TOrgUserSearch;
  orgIdentitySearch: TOrgIdentitySearch;
  projectIdentitySearch: TProjectIdentitySearch;
};

export class AuditLogAiFilterService implements TAuditLogAiFilterService {
  constructor(private readonly deps: TAuditLogAiFilterServiceDeps) {}

  async generateFilter({
    actor,
    prompt,
    projectId,
    timezone,
    currentFilters
  }: TGenerateAuditLogFilterInput): Promise<TGeneratedAuditLogFilter> {
    let environments: { slug: string; name: string }[] = [];
    let scope: TAuditLogAiFilterScope = { type: "organization", name: actor.org.name };

    if (projectId) {
      const permission = await this.deps.projectPermissionService.getProjectPermission({ actor, projectId });
      permission.assert({ action: ProjectPermissionAuditLogsActions.Read, subject: ProjectPermissionSub.AuditLogs });
      if (permission.project.type !== ProjectType.SecretManager) {
        throw new RuleViolationError({
          message: "Asking in plain English is available for Secrets Management projects and organization audit logs."
        });
      }

      environments = ((await this.deps.projectEnvironments.findLiveEnvironments([projectId])).get(projectId) ?? []).map(
        ({ slug, name }) => ({ slug, name })
      );
      scope = { type: "project", name: permission.project.name, environments };
    } else {
      const permission = await this.deps.orgPermissionService.getOrgPermission({ actor });
      permission.assert({ action: OrgPermissionAuditLogsActions.Read, subject: OrgPermissionSubjects.AuditLogs });
    }

    const now = new Date();
    const answer = await this.deps.aiService.generateStructuredOutput({
      actor,
      system: AUDIT_LOG_AI_FILTER_SYSTEM_PROMPT,
      prompt: buildAuditLogAiFilterPrompt({ question: prompt, now, timezone, scope, currentFilters }),
      tool: AUDIT_LOG_AI_FILTER_TOOL
    });

    let actorType = answer.actorType ?? null;
    let matchedActor: { id: string; name: string } | null = null;
    if (answer.actor) {
      // A question that names no actor type may mean either, so users are tried first
      const candidateTypes: TNamedActorType[] =
        actorType === ActorType.USER || actorType === ActorType.IDENTITY
          ? [actorType]
          : [ActorType.USER, ActorType.IDENTITY];
      for await (const candidateType of candidateTypes) {
        matchedActor = await this.resolveActor(actor, candidateType, answer.actor, projectId);
        if (matchedActor) {
          actorType = candidateType;
          break;
        }
      }
    }

    // Environment, folder and secret filters only exist in a project, and only events that read or change secrets
    // record them
    const secretFiltersApply =
      Boolean(projectId) &&
      (!answer.eventType.length ||
        answer.eventType.some((eventType) => FILTERABLE_SECRET_EVENT_TYPES.includes(eventType)));
    const environmentSearch = answer.environment?.toLowerCase();
    // A slug is unique in a project and a display name may not be, so a slug wins and a name must match only one
    const namedEnvironments = environments.filter(({ name }) => name.toLowerCase() === environmentSearch);
    const matchedEnvironment =
      environments.find(({ slug }) => slug.toLowerCase() === environmentSearch) ??
      (namedEnvironments.length === 1 ? namedEnvironments[0] : undefined);
    const environment = (secretFiltersApply && environmentSearch && matchedEnvironment?.slug) || null;
    const secretPath = secretFiltersApply && answer.secretPath ? canonicalizeSecretPath(answer.secretPath) : null;
    const secretKey = (secretFiltersApply && answer.secretKey) || null;
    // The audit log page offers the certificate filter at the organization level, not in a Secrets Management project
    const certificate = (!projectId && answer.certificate) || null;

    const timeRange = resolveAuditLogAiTimeRange(answer.timeRange, now);

    return {
      filter: {
        eventType: answer.eventType,
        actorType,
        actor: matchedActor?.id ?? null,
        userAgentType: answer.userAgentType ?? null,
        environment,
        secretPath,
        secretKey,
        certificate,
        startDate: timeRange?.startDate.toISOString() ?? null,
        endDate: timeRange?.endDate.toISOString() ?? null
      },
      actorName: matchedActor?.name ?? null,
      relativeTimeRange: timeRange?.relativeTimeRange ?? null,
      refinesCurrentSearch: answer.refinesCurrentSearch
    };
  }

  // Audit logs store the actor's ID, so the name the question uses is matched against members. A name that matches no
  // one, or more than one, sets no actor.
  private async resolveActor(
    actor: TActorContext,
    actorType: TNamedActorType,
    search: string,
    projectId: string | undefined
  ): Promise<TActorCandidate | null> {
    const candidates = await this.findActorCandidates(actor, actorType, search, projectId);
    const exact = candidates.filter(({ keys }) => keys.some((key) => key?.toLowerCase() === search.toLowerCase()));
    const [match, ...others] = exact.length ? exact : candidates;
    return match && !others.length ? match : null;
  }

  // The users or machine identities, among those the requester can view, that a name or ID could mean
  private async findActorCandidates(
    actor: TActorContext,
    actorType: TNamedActorType,
    search: string,
    projectId: string | undefined
  ): Promise<TActorCandidate[]> {
    const isId = z.string().uuid().safeParse(search).success;

    if (actorType === ActorType.USER) {
      const permission = await this.deps.orgPermissionService.getOrgPermission({ actor });
      if (!permission.can({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member })) {
        return [];
      }
      // Matched in the whole organization, since project access can come through a group
      const users = await this.findUsers(actor.org.id, search, isId);
      return users.map((user) => ({
        id: user.id,
        name: user.email || user.username,
        keys: [user.id, user.email, user.username, [user.firstName, user.lastName].filter(Boolean).join(" ")]
      }));
    }

    // The identity services check identity read permission, including rules limited to single identities
    try {
      const memberships = projectId
        ? await this.findProjectIdentities(actor, projectId, search, isId)
        : await this.findOrgIdentities(actor, search, isId);
      return memberships.map(({ identity }) => ({
        id: identity.id,
        name: identity.name,
        keys: [identity.id, identity.name]
      }));
    } catch (error) {
      if (error instanceof EntityNotFoundError || error instanceof PermissionDeniedError) return [];
      throw error;
    }
  }

  private async findUsers(orgId: string, search: string, isId: boolean) {
    if (!isId) return this.deps.orgUserSearch.searchUserMembers({ orgId, search, limit: MAX_ACTOR_MATCHES });
    const user = await this.deps.orgUserSearch.findUserMember({ orgId, userId: search });
    return user ? [user] : [];
  }

  private async findOrgIdentities(actor: TActorContext, search: string, isId: boolean) {
    if (isId) return [await this.deps.orgIdentitySearch.getMembership({ actor, identityId: search })];
    const { docs } = await this.deps.orgIdentitySearch.listMemberships({
      actor,
      identityName: search,
      limit: MAX_ACTOR_MATCHES
    });
    return docs;
  }

  private async findProjectIdentities(actor: TActorContext, projectId: string, search: string, isId: boolean) {
    if (isId) return [await this.deps.projectIdentitySearch.getMembership({ actor, projectId, identityId: search })];
    const { docs } = await this.deps.projectIdentitySearch.listMemberships({
      actor,
      projectId,
      identityName: search,
      limit: MAX_ACTOR_MATCHES
    });
    return docs;
  }
}
