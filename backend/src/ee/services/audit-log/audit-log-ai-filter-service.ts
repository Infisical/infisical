import { z } from "zod";

import { AccessScope, AccessScopeData, ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import type { TIdentityOrgMembershipService } from "@app/domains/platform/org-management/ce/module";
import {
  OrgPermissionAuditLogsActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import type { TIdentityProjectMembershipService } from "@app/domains/platform/project-management/ce/module";
import {
  ProjectPermissionAuditLogsActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { canonicalizeSecretPath } from "@app/lib/fn";
import { TAiServiceFactory } from "@app/services/ai/ai-service";
import { TMembershipUserDALFactory } from "@app/services/membership-user/membership-user-dal";
import { TProjectEnvDALFactory } from "@app/services/project-env/project-env-dal";

import {
  AUDIT_LOG_AI_FILTER_SYSTEM_PROMPT,
  AUDIT_LOG_AI_FILTER_TOOL,
  buildAuditLogAiFilterPrompt,
  resolveAuditLogAiTimeRange
} from "./audit-log-ai-filter-fns";
import { filterableSecretEvents } from "./audit-log-types";

const MAX_ACTOR_MATCHES = 20;

type TAuditLogAiFilterServiceFactoryDep = {
  aiService: Pick<TAiServiceFactory, "generateStructuredOutput">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "find">;
  membershipUserDAL: Pick<TMembershipUserDALFactory, "findUsers">;
  identityOrgMembershipService: Pick<TIdentityOrgMembershipService, "listMemberships" | "getMembership">;
  identityProjectMembershipService: Pick<TIdentityProjectMembershipService, "listMemberships" | "getMembership">;
};

export type TAuditLogAiFilterServiceFactory = ReturnType<typeof auditLogAiFilterServiceFactory>;

export const auditLogAiFilterServiceFactory = ({
  aiService,
  orgPermissionService,
  projectPermissionService,
  projectEnvDAL,
  membershipUserDAL,
  identityOrgMembershipService,
  identityProjectMembershipService
}: TAuditLogAiFilterServiceFactoryDep) => {
  // The users or machine identities, among those the requester can view, that a name or ID could mean
  const $findOrgIdentities = async (actor: TActorContext, search: string, isId: boolean) =>
    isId
      ? [await identityOrgMembershipService.getMembership({ actor, identityId: search })]
      : (await identityOrgMembershipService.listMemberships({ actor, identityName: search, limit: MAX_ACTOR_MATCHES }))
          .docs;

  const $findProjectIdentities = async (actor: TActorContext, projectId: string, search: string, isId: boolean) =>
    isId
      ? [await identityProjectMembershipService.getMembership({ actor, projectId, identityId: search })]
      : (
          await identityProjectMembershipService.listMemberships({
            actor,
            projectId,
            identityName: search,
            limit: MAX_ACTOR_MATCHES
          })
        ).docs;

  const $findActorCandidates = async (
    actorType: ActorType.USER | ActorType.IDENTITY,
    search: string,
    scopeData: AccessScopeData,
    actor: TActorContext
  ): Promise<{ id: string; name: string; keys: (string | null | undefined)[] }[]> => {
    const isId = z.string().uuid().safeParse(search).success;

    if (actorType === ActorType.USER) {
      const permission = await orgPermissionService.getOrgPermission({ actor });
      if (!permission.can({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member })) {
        return [];
      }
      // Matched in the whole organization, since project access can come through a group
      const { data } = await membershipUserDAL.findUsers({
        scopeData: { scope: AccessScope.Organization, orgId: scopeData.orgId },
        filter: isId ? { userId: search } : { search, limit: MAX_ACTOR_MATCHES }
      });
      return data.map(({ user }) => ({
        id: user.id,
        name: user.email || user.username,
        keys: [user.id, user.email, user.username, [user.firstName, user.lastName].filter(Boolean).join(" ")]
      }));
    }

    // The identity service checks identity read permission, including rules limited to single identities
    try {
      const memberships =
        scopeData.scope === AccessScope.Project
          ? await $findProjectIdentities(actor, scopeData.projectId, search, isId)
          : await $findOrgIdentities(actor, search, isId);
      return memberships.map(({ identity }) => ({
        id: identity.id,
        name: identity.name,
        keys: [identity.id, identity.name]
      }));
    } catch (error) {
      if (
        error instanceof NotFoundError ||
        error instanceof EntityNotFoundError ||
        error instanceof PermissionDeniedError
      ) {
        return [];
      }
      throw error;
    }
  };

  // Audit logs store the actor's ID, so the name the question uses is matched against members. A name that
  // matches no one, or more than one, sets no actor.
  const $resolveActor = async (
    actorType: ActorType.USER | ActorType.IDENTITY,
    search: string,
    scopeData: AccessScopeData,
    actor: TActorContext
  ) => {
    const candidates = await $findActorCandidates(actorType, search, scopeData, actor);
    const exact = candidates.filter(({ keys }) => keys.some((key) => key?.toLowerCase() === search.toLowerCase()));
    const [match, ...others] = exact.length ? exact : candidates;
    return match && !others.length ? match : null;
  };

  const generateFilter = async (
    {
      prompt,
      projectId,
      timezone,
      currentFilters
    }: { prompt: string; projectId?: string; timezone: string; currentFilters: { property: string; value: string }[] },
    actor: TActorContext
  ) => {
    let scopeData: AccessScopeData = { scope: AccessScope.Organization, orgId: actor.org.id };
    let environments: { slug: string; name: string }[] = [];
    let scope: Parameters<typeof buildAuditLogAiFilterPrompt>[0]["scope"] = {
      type: "organization",
      name: actor.org.name
    };

    if (projectId) {
      const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
      permission.assert({ action: ProjectPermissionAuditLogsActions.Read, subject: ProjectPermissionSub.AuditLogs });
      if (permission.project.type !== ProjectType.SecretManager) {
        throw new BadRequestError({
          message: "Asking in plain English is available for Secrets Management projects and organization audit logs."
        });
      }

      environments = (await projectEnvDAL.find({ projectId })).map(({ slug, name }) => ({ slug, name }));
      scopeData = { scope: AccessScope.Project, orgId: actor.org.id, projectId };
      scope = { type: "project", name: permission.project.name, environments };
    } else {
      const permission = await orgPermissionService.getOrgPermission({ actor });
      permission.assert({ action: OrgPermissionAuditLogsActions.Read, subject: OrgPermissionSubjects.AuditLogs });
    }

    const now = new Date();
    const answer = await aiService.generateStructuredOutput({
      actor,
      system: AUDIT_LOG_AI_FILTER_SYSTEM_PROMPT,
      prompt: buildAuditLogAiFilterPrompt({ question: prompt, now, timezone, scope, currentFilters }),
      tool: AUDIT_LOG_AI_FILTER_TOOL
    });

    let actorType = answer.actorType ?? null;
    let matchedActor: { id: string; name: string } | null = null;
    if (answer.actor) {
      // A question that names no actor type may mean either, so users are tried first
      const candidateTypes: (ActorType.USER | ActorType.IDENTITY)[] =
        actorType === ActorType.USER || actorType === ActorType.IDENTITY
          ? [actorType]
          : [ActorType.USER, ActorType.IDENTITY];
      for await (const candidateType of candidateTypes) {
        matchedActor = await $resolveActor(candidateType, answer.actor, scopeData, actor);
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
      (!answer.eventType.length || answer.eventType.some((eventType) => filterableSecretEvents.includes(eventType)));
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
  };

  return { generateFilter };
};
