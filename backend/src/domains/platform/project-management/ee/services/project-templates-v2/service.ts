import { ProjectType } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { Plan, PlanFeature, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import type { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { unpackPermissions } from "@app/lib/casl/permission-schemas";

import {
  ProjectTemplateDefinition,
  TProjectTemplateDefinitionDraft,
  TTemplateEnvironmentItem
} from "../../models/project-template-definition";
import { ProjectTemplateLinkStatus } from "../../models/project-template-link";
import { ProjectTemplateV2 } from "../../models/project-template-v2";
import {
  TPage,
  TProjectManagementEeStores,
  TProjectTemplateLinkStore,
  TProjectTemplateMemberLookupStore,
  TProjectTemplateStore,
  TProjectTemplateV2Store
} from "../dependencies";

type TSectionInput<TItem> = { strict: boolean; items: TItem[] };

export type TProjectTemplateV2Content = {
  name: string;
  description?: string | null;
  environments: TSectionInput<{ id?: string; name: string; slug: string; position: number }>;
  accessControl: {
    roles: TSectionInput<{ id?: string; name: string; slug: string; permissions: unknown[] }>;
    users: TSectionInput<{ id?: string; username: string; roles: string[] }>;
    groups: TSectionInput<{ id?: string; slug: string; roles: string[] }>;
    identities: TSectionInput<{ id?: string; identityId?: string; identityName?: string; roles: string[] }>;
  };
};

export type TCreateProjectTemplateV2Input = TProjectTemplateV2Content & { type: ProjectType };

type TSectionView<TItem> = { strict: boolean; items: TItem[] };

export type TProjectTemplateV2View = {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  type: ProjectType;
  revision: number;
  lastAppliedRevision: number | null;
  lastAppliedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  environments: TSectionView<TTemplateEnvironmentItem>;
  accessControl: {
    roles: TSectionView<{
      id: string;
      name: string;
      slug: string;
      permissions: ReturnType<typeof unpackPermissions>;
    }>;
    // username, slug and an organization identity's name are null once it left the organization.
    users: TSectionView<{ id: string; userId: string; username: string | null; roles: string[] }>;
    groups: TSectionView<{ id: string; groupId: string; slug: string | null; roles: string[] }>;
    identities: TSectionView<{
      id: string;
      identityId: string | null;
      identityName: string | null;
      roles: string[];
    }>;
  };
};

export type TProjectTemplateV2Summary = Omit<TProjectTemplateV2View, "environments" | "accessControl"> & {
  linkedProjectCount: number;
};

export type TProjectTemplateLinkedProject = {
  id: string;
  name: string | null;
  slug: string | null;
  status: ProjectTemplateLinkStatus;
  appliedRevision: number | null;
  lastError: string | null;
  updatedAt: Date;
};

export type TProjectTemplateV2Service = {
  listTemplates(
    input: { actor: TActorContext; type?: ProjectType } & TPage
  ): Promise<{ projectTemplates: TProjectTemplateV2Summary[]; totalCount: number }>;
  getTemplate(input: { actor: TActorContext; templateId: string }): Promise<TProjectTemplateV2View>;
  createTemplate(input: {
    actor: TActorContext;
    template: TCreateProjectTemplateV2Input;
  }): Promise<TProjectTemplateV2View>;
  // `revision` is the one the caller's edit started from; a save made since then is refused with a conflict.
  updateTemplate(input: {
    actor: TActorContext;
    templateId: string;
    revision: number;
    template: TProjectTemplateV2Content;
  }): Promise<TProjectTemplateV2View>;
  // Returns the template as it was. Linked projects keep their resources and are no longer linked.
  deleteTemplate(input: { actor: TActorContext; templateId: string }): Promise<TProjectTemplateV2View>;
  listLinkedProjects(input: { actor: TActorContext; templateId: string } & TPage): Promise<{
    template: { id: string; name: string };
    projects: TProjectTemplateLinkedProject[];
    totalCount: number;
  }>;
};

const planRefusal = (verb: string) =>
  `Failed to ${verb} project template due to plan restriction. Upgrade plan to access project templates.`;

const notFound = (templateId: string) =>
  new EntityNotFoundError({ message: `Could not find project template with ID ${templateId}` });

const assertEnvironmentLimit = (plan: Plan, count: number, action: "create" | "update") => {
  if (plan.exceeds(PlanLimit.Environments, count, 0)) {
    throw new RuleViolationError({
      message: `Failed to ${action} project template due to environment count exceeding your current limit of ${plan.limit(PlanLimit.Environments)}. Contact Infisical to increase limit.`
    });
  }
};

const problemsOf = (error: unknown): string[] | null => {
  if (!(error instanceof RuleViolationError)) return null;
  const problems = (error.details as { problems?: unknown } | undefined)?.problems;
  return Array.isArray(problems) ? (problems as string[]) : null;
};

const summaryOf = (template: ProjectTemplateV2, linkedProjectCount: number): TProjectTemplateV2Summary => {
  const {
    definition: _definition,
    lastAppliedByActorType: _type,
    lastAppliedByActorId: _id,
    ...rest
  } = template.toJSON();
  return {
    ...rest,
    description: rest.description ?? null,
    type: template.type,
    lastAppliedRevision: rest.lastAppliedRevision ?? null,
    lastAppliedAt: rest.lastAppliedAt ?? null,
    linkedProjectCount
  };
};

export class ProjectTemplateV2Service implements TProjectTemplateV2Service {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly projectsService: TProjectsService,
    // v1 templates share the name space and the Cloud cap with v2 ones.
    private readonly projectTemplateStore: TProjectTemplateStore,
    private readonly projectTemplateV2Store: TProjectTemplateV2Store,
    private readonly projectTemplateLinkStore: TProjectTemplateLinkStore,
    private readonly projectTemplateMemberLookupStore: TProjectTemplateMemberLookupStore,
    private readonly transactionRunner: TTransactionRunner<TProjectManagementEeStores>,
    // Cloud caps Secrets Management templates per org tree. Self-hosted has no cap.
    private readonly isCloud: boolean
  ) {}

  async listTemplates({ actor, type, offset, limit }: { actor: TActorContext; type?: ProjectType } & TPage) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });

    const { templates, totalCount } = await this.projectTemplateV2Store.listByOrg({
      orgId: actor.org.id,
      type,
      offset,
      limit
    });
    const linkCounts = await this.projectTemplateLinkStore.countByTemplates(templates.map((template) => template.id));
    return {
      projectTemplates: templates.map((template) => summaryOf(template, linkCounts.get(template.id) ?? 0)),
      totalCount
    };
  }

  async getTemplate({ actor, templateId }: { actor: TActorContext; templateId: string }) {
    const template = await this.findInOrg(actor, templateId);
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });
    return this.toView(template);
  }

  async createTemplate({ actor, template: input }: { actor: TActorContext; template: TCreateProjectTemplateV2Input }) {
    const plan = await this.assertPlan(actor, planRefusal("create"));
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Create, subject: OrgPermissionSubjects.ProjectTemplates });

    const orgId = actor.org.id;
    assertEnvironmentLimit(plan, input.environments.items.length, "create");
    await this.assertNameAvailable(orgId, input.name);
    const definition = await this.buildDefinition(orgId, input);
    const template = ProjectTemplateV2.create({
      orgId,
      name: input.name,
      description: input.description,
      type: input.type,
      definition
    });

    const templateCap =
      this.isCloud && input.type === ProjectType.SecretManager
        ? plan.limit(PlanLimit.SecretsProjectTemplatesPerOrg)
        : null;
    const created = await this.transactionRunner.run(async ({ stores }) => {
      if (templateCap !== null && templateCap !== undefined) {
        // The cap spans the root org and its sub-orgs, so sub-orgs cannot multiply it.
        const tree = { rootOrgId: actor.org.rootOrgId, type: ProjectType.SecretManager };
        const used =
          (await stores.projectTemplateStore.countByTypeInOrgTree(tree)) +
          (await stores.projectTemplateV2Store.countByTypeInOrgTree(tree));
        if (used + 1 > templateCap) {
          throw new RuleViolationError({
            name: "ResourceLimitExceeded",
            message: `Your organization and its sub-organizations already have the maximum of ${templateCap} Secrets Management project templates. Delete templates you no longer use before creating another.`
          });
        }
      }
      return stores.projectTemplateV2Store.insert(template);
    });
    return this.toView(created, { readFrom: ReadFrom.Primary });
  }

  async updateTemplate({
    actor,
    templateId,
    revision,
    template: input
  }: {
    actor: TActorContext;
    templateId: string;
    revision: number;
    template: TProjectTemplateV2Content;
  }) {
    const plan = await this.assertPlan(actor, planRefusal("update"));
    // Primary read: the revision check must see the latest save.
    const template = await this.findInOrg(actor, templateId, { readFrom: ReadFrom.Primary });
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.ProjectTemplates });
    template.assertUnchangedSince(revision);

    assertEnvironmentLimit(plan, input.environments.items.length, "update");
    if (input.name !== template.name) await this.assertNameAvailable(template.orgId, input.name);
    const definition = await this.buildDefinition(template.orgId, input, template.definition);

    const isChanged = template.replaceContent(
      { name: input.name, description: input.description ?? null, definition },
      revision
    );
    if (!isChanged) return this.toView(template);

    const saved = await this.transactionRunner.run(({ stores }) =>
      stores.projectTemplateV2Store.saveIfUnchangedSince(template, revision)
    );
    if (!saved) {
      throw new StateConflictError({
        message: `Project template "${template.name}" was changed by someone else while you were saving it. Reload the template and make your changes again.`
      });
    }
    return this.toView(saved, { readFrom: ReadFrom.Primary });
  }

  async deleteTemplate({ actor, templateId }: { actor: TActorContext; templateId: string }) {
    const template = await this.findInOrg(actor, templateId);
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Delete, subject: OrgPermissionSubjects.ProjectTemplates });

    const view = await this.toView(template);
    const deleted = await this.projectTemplateV2Store.deleteById(templateId);
    if (!deleted) throw notFound(templateId);
    return view;
  }

  async listLinkedProjects({ actor, templateId, offset, limit }: { actor: TActorContext; templateId: string } & TPage) {
    const template = await this.findInOrg(actor, templateId);
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });

    const { links, totalCount } = await this.projectTemplateLinkStore.listByTemplate({ templateId, offset, limit });
    const projectIds = links.map((link) => link.projectId);
    const live = await this.projectsService.listProjectsByIds({ projectIds, orgIds: [template.orgId] });
    const projects = new Map(live.map((project) => [project.id, project]));
    // A project in its deletion grace period is still linked; the live list leaves it out.
    const deleted = await Promise.all(
      projectIds
        .filter((projectId) => !projects.has(projectId))
        .map((projectId) => this.projectsService.findIncludingDeleted(projectId))
    );
    deleted.forEach((project) => {
      if (project) projects.set(project.id, project);
    });

    return {
      template: { id: template.id, name: template.name },
      projects: links.map((link) => {
        const { projectId, status, appliedRevision, lastError, updatedAt } = link.toJSON();
        const project = projects.get(projectId);
        return {
          id: projectId,
          name: project?.name ?? null,
          slug: project?.slug ?? null,
          status,
          appliedRevision: appliedRevision ?? null,
          lastError: lastError ?? null,
          updatedAt
        };
      }),
      totalCount
    };
  }

  private async findInOrg(actor: TActorContext, templateId: string, options?: { readFrom: ReadFrom }) {
    const template = await this.projectTemplateV2Store.findById(templateId, options);
    if (!template || !template.belongsTo(actor.org.id)) throw notFound(templateId);
    return template;
  }

  private async assertPlan(actor: TActorContext, message: string): Promise<Plan> {
    const plan = await this.licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.ProjectTemplates)) throw new RuleViolationError({ message });
    return plan;
  }

  private async assertNameAvailable(orgId: string, name: string) {
    const [v1, v2] = await Promise.all([
      this.projectTemplateStore.findByName({ orgId, name }),
      this.projectTemplateV2Store.findByName({ orgId, name })
    ]);
    if (v1 || v2)
      throw new RuleViolationError({ message: `A project template with the name "${name}" already exists.` });
  }

  // Resolves members to ids, then validates the whole definition, refusing with every problem at once.
  private async buildDefinition(
    orgId: string,
    { environments, accessControl }: TProjectTemplateV2Content,
    previous?: ProjectTemplateDefinition
  ): Promise<ProjectTemplateDefinition> {
    const { roles, users, groups, identities } = accessControl;
    const [foundUsers, foundGroups, foundIdentities] = await Promise.all([
      this.projectTemplateMemberLookupStore.findOrgUsersByUsernames({
        orgId,
        usernames: users.items.map((user) => user.username)
      }),
      this.projectTemplateMemberLookupStore.findOrgGroupsBySlugs({
        orgId,
        slugs: groups.items.map((group) => group.slug.toLowerCase())
      }),
      this.projectTemplateMemberLookupStore.findOrgIdentitiesByIds({
        orgId,
        identityIds: identities.items.flatMap((identity) => (identity.identityId ? [identity.identityId] : []))
      })
    ]);

    const problems: string[] = [];
    const userIdOf = new Map(foundUsers.map((user) => [user.username.toLowerCase(), user.userId]));
    const missingUsers = users.items.filter((user) => !userIdOf.has(user.username.toLowerCase()));
    if (missingUsers.length) {
      problems.push(
        `The following users are not members of this organization: ${missingUsers.map((user) => user.username).join(", ")}.`
      );
    }
    const groupIdOf = new Map(foundGroups.map((group) => [group.slug.toLowerCase(), group.groupId]));
    const missingGroups = groups.items.filter((group) => !groupIdOf.has(group.slug.toLowerCase()));
    if (missingGroups.length) {
      problems.push(
        `The following groups do not exist in this organization: ${missingGroups.map((group) => group.slug).join(", ")}.`
      );
    }
    const foundIdentityIds = new Set(foundIdentities.map((identity) => identity.identityId));
    const missingIdentities = identities.items.filter(
      (identity) => identity.identityId && !foundIdentityIds.has(identity.identityId)
    );
    if (missingIdentities.length) {
      problems.push(
        `The following machine identities do not exist in this organization: ${missingIdentities.map((identity) => identity.identityId).join(", ")}.`
      );
    }

    // An unresolved member keeps the id it had, so it isn't also reported as pointing at someone else.
    const previousRecord = previous?.toJSON();
    const previousUserId = (id?: string) => previousRecord?.users.items.find((item) => item.id === id)?.userId;
    const previousGroupId = (id?: string) => previousRecord?.groups.items.find((item) => item.id === id)?.groupId;

    const draft: TProjectTemplateDefinitionDraft = {
      environments: { allowProjectItems: !environments.strict, items: environments.items },
      roles: { allowProjectItems: !roles.strict, items: roles.items },
      users: {
        allowProjectItems: !users.strict,
        items: users.items.map(({ id, username, roles: userRoles }) => ({
          id,
          userId: userIdOf.get(username.toLowerCase()) ?? previousUserId(id) ?? `unresolved:${username}`,
          roles: userRoles
        }))
      },
      groups: {
        allowProjectItems: !groups.strict,
        items: groups.items.map(({ id, slug, roles: groupRoles }) => ({
          id,
          groupId: groupIdOf.get(slug.toLowerCase()) ?? previousGroupId(id) ?? `unresolved:${slug}`,
          roles: groupRoles
        }))
      },
      identities: {
        allowProjectItems: !identities.strict,
        items: identities.items.map(({ id, identityId, identityName, roles: identityRoles }) => ({
          id,
          identityId: identityId ?? null,
          identityName: identityId ? null : (identityName ?? null),
          roles: identityRoles
        }))
      }
    };

    let definition: ProjectTemplateDefinition | null = null;
    try {
      definition = ProjectTemplateDefinition.fromDraft(draft, previous);
    } catch (error) {
      const definitionProblems = problemsOf(error);
      if (!definitionProblems) throw error;
      problems.push(...definitionProblems);
    }
    if (!definition || problems.length) {
      throw new RuleViolationError({
        message: `The project template is invalid: ${problems.join(" ")}`,
        details: { problems }
      });
    }
    return definition;
  }

  private async toView(template: ProjectTemplateV2, options?: { readFrom: ReadFrom }): Promise<TProjectTemplateV2View> {
    const { definition, ...record } = template.toJSON();
    const [users, groups, identities] = await Promise.all([
      this.projectTemplateMemberLookupStore.findOrgUsersByIds(
        { orgId: template.orgId, userIds: template.definition.userIds },
        options
      ),
      this.projectTemplateMemberLookupStore.findOrgGroupsByIds(
        { orgId: template.orgId, groupIds: template.definition.groupIds },
        options
      ),
      this.projectTemplateMemberLookupStore.findOrgIdentitiesByIds(
        { orgId: template.orgId, identityIds: template.definition.identityIds },
        options
      )
    ]);
    const usernameOf = new Map(users.map((user) => [user.userId, user.username]));
    const slugOf = new Map(groups.map((group) => [group.groupId, group.slug]));
    const identityNameOf = new Map(identities.map((identity) => [identity.identityId, identity.name]));
    const unpacked = template.definition.toUnpacked();

    return {
      id: record.id,
      orgId: record.orgId,
      name: record.name,
      description: record.description ?? null,
      type: template.type,
      revision: record.revision,
      lastAppliedRevision: record.lastAppliedRevision ?? null,
      lastAppliedAt: record.lastAppliedAt ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      environments: { strict: !definition.environments.allowProjectItems, items: definition.environments.items },
      accessControl: {
        roles: { strict: !unpacked.roles.allowProjectItems, items: unpacked.roles.items },
        users: {
          strict: !definition.users.allowProjectItems,
          items: definition.users.items.map((user) => ({ ...user, username: usernameOf.get(user.userId) ?? null }))
        },
        groups: {
          strict: !definition.groups.allowProjectItems,
          items: definition.groups.items.map((group) => ({ ...group, slug: slugOf.get(group.groupId) ?? null }))
        },
        identities: {
          strict: !definition.identities.allowProjectItems,
          items: definition.identities.items.map((identity) => ({
            ...identity,
            identityName: identity.identityId
              ? (identityNameOf.get(identity.identityId) ?? null)
              : identity.identityName
          }))
        }
      }
    };
  }
}
