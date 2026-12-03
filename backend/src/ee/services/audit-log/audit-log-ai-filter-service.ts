import { z } from "zod";

import { AccessScope, AccessScopeData, ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import {
  OrgPermissionAuditLogsActions,
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAuditLogsActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { canonicalizeSecretPath } from "@app/lib/fn";
import { TAiServiceFactory } from "@app/services/ai/ai-service";
import { TMembershipIdentityServiceFactory } from "@app/services/membership-identity/membership-identity-service";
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
  membershipIdentityService: Pick<TMembershipIdentityServiceFactory, "listMemberships" | "getMembershipByIdentityId">;
};

export type TAuditLogAiFilterServiceFactory = ReturnType<typeof auditLogAiFilterServiceFactory>;

export const auditLogAiFilterServiceFactory = ({
  aiService,
  orgPermissionService,
  projectPermissionService,
  projectEnvDAL,
  membershipUserDAL,
  membershipIdentityService
}: TAuditLogAiFilterServiceFactoryDep) => {
  // The users or machine identities a name or ID could mean, or null when the requester can't list them
  const $findActorCandidates = async (
    actorType: ActorType.USER | ActorType.IDENTITY,
    search: string,
    scopeData: AccessScopeData,
    actor: TActorContext
  ): Promise<{ id: string; name: string; keys: (string | null | undefined)[] }[] | null> => {
    const isId = z.string().uuid().safeParse(search).success;

    if (actorType === ActorType.USER) {
      const permission = await orgPermissionService.getOrgPermission({ actor });
      if (!permission.can({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member })) {
        return null;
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
      const memberships = isId
        ? [
            await membershipIdentityService.getMembershipByIdentityId({
              actor,
              scopeData,
              selector: { identityId: search }
            })
          ]
        : (
            await membershipIdentityService.listMemberships({
              actor,
              scopeData,
              data: { identityName: search, limit: MAX_ACTOR_MATCHES }
            })
          ).data;
      return memberships.map(({ identity }) => ({
        id: identity.id,
        name: identity.name,
        keys: [identity.id, identity.name]
      }));
    } catch (error) {
      if (error instanceof NotFoundError) return [];
      if (error instanceof PermissionDeniedError) return null;
      throw error;
    }
  };

  // Audit logs store the actor's ID, so the name the question uses is matched against members
  const $resolveActor = async (
    actorType: ActorType.USER | ActorType.IDENTITY,
    search: string,
    scopeData: AccessScopeData,
    actor: TActorContext
  ) => {
    const kind = actorType === ActorType.USER ? "user" : "machine identity";
    const where =
      actorType === ActorType.IDENTITY && scopeData.scope === AccessScope.Project ? "project" : "organization";
    const candidates = await $findActorCandidates(actorType, search, scopeData, actor);
    if (!candidates) {
      return {
        actor: null,
        note: `You can't view this ${where}'s ${kind === "user" ? "members" : "machine identities"}, so the search isn't limited to one ${kind}.`
      };
    }

    const exact = candidates.filter(({ keys }) => keys.some((key) => key?.toLowerCase() === search.toLowerCase()));
    const [match, ...others] = exact.length ? exact : candidates;
    if (match && !others.length) return { actor: match, note: null };

    return {
      actor: null,
      note: candidates.length
        ? `More than one ${kind} matches "${search}". Ask again with their ${actorType === ActorType.USER ? "email" : "full name"}.`
        : `No ${kind} in this ${where} matches "${search}", so the search isn't limited to one ${kind}.`
    };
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
      orgId: actor.org.id,
      system: AUDIT_LOG_AI_FILTER_SYSTEM_PROMPT,
      prompt: buildAuditLogAiFilterPrompt({ question: prompt, now, timezone, scope, currentFilters }),
      tool: AUDIT_LOG_AI_FILTER_TOOL
    });
    const notes = [...(answer.notes ?? [])];

    let actorType = answer.actorType ?? null;
    let matchedActor: { id: string; name: string } | null = null;
    if (answer.actor) {
      // A question that names no actor type may mean either, so users are tried first
      const candidateTypes: (ActorType.USER | ActorType.IDENTITY)[] =
        actorType === ActorType.USER || actorType === ActorType.IDENTITY
          ? [actorType]
          : [ActorType.USER, ActorType.IDENTITY];
      const actorNotes: string[] = [];
      for await (const candidateType of candidateTypes) {
        const resolved = await $resolveActor(candidateType, answer.actor, scopeData, actor);
        if (resolved.actor) {
          matchedActor = resolved.actor;
          actorType = candidateType;
          break;
        }
        actorNotes.push(resolved.note);
      }
      if (!matchedActor) notes.push(...actorNotes);
    }

    let environment = answer.environment ?? null;
    let secretPath = answer.secretPath ? canonicalizeSecretPath(answer.secretPath) : null;
    let secretKey = answer.secretKey ?? null;
    if (environment || secretPath || secretKey) {
      const coversSecretEvents =
        !answer.eventType.length || answer.eventType.some((eventType) => filterableSecretEvents.includes(eventType));
      if (!projectId || !coversSecretEvents) {
        environment = null;
        secretPath = null;
        secretKey = null;
        notes.push(
          projectId
            ? "Environment, folder and secret filters only apply to reading and changing secrets, so they aren't used."
            : "Open a project's audit logs to search by environment, folder or secret."
        );
      } else if (environment) {
        const search = environment.toLowerCase();
        const match = environments.find(
          ({ slug, name }) => slug.toLowerCase() === search || name.toLowerCase() === search
        );
        if (!match) {
          notes.push(`"${environment}" isn't an environment in this project, so the search covers every environment.`);
        }
        environment = match?.slug ?? null;
      }
    }

    const timeRange = resolveAuditLogAiTimeRange(answer.timeRange, now);
    if (timeRange?.note) notes.push(timeRange.note);
    if (answer.timeRange?.start && !timeRange) {
      notes.push("The question's period isn't in the past, so the time range doesn't change.");
    }

    return {
      filter: {
        eventType: answer.eventType,
        actorType,
        actor: matchedActor?.id ?? null,
        userAgentType: answer.userAgentType ?? null,
        environment,
        secretPath,
        secretKey,
        startDate: timeRange?.startDate.toISOString() ?? null,
        endDate: timeRange?.endDate.toISOString() ?? null
      },
      actorName: matchedActor?.name ?? null,
      relativeTimeRange: timeRange?.relativeTimeRange ?? null,
      refinesCurrentSearch: answer.refinesCurrentSearch,
      notes
    };
  };

  return { generateFilter };
};
