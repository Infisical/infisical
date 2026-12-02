import { ProjectType } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { PlanFeature, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import {
  ProjectTemplate,
  TProjectTemplateEnvironment,
  TProjectTemplateEnvironmentLimit,
  TProjectTemplateGroupInput,
  TProjectTemplateIdentityInput,
  TProjectTemplateProjectManagedIdentity,
  TProjectTemplateRoleInput,
  TProjectTemplateUserInput,
  TProjectTemplateView
} from "../../models/project-template";
import { TProjectManagementEeStores, TProjectTemplateMemberWrites, TProjectTemplateStore } from "../dependencies";

export type TCreateProjectTemplateInput = {
  name: string;
  type: ProjectType;
  description?: string;
  roles: TProjectTemplateRoleInput[];
  environments?: TProjectTemplateEnvironment[] | null;
  users?: TProjectTemplateUserInput[] | null;
  groups?: TProjectTemplateGroupInput[] | null;
  identities?: TProjectTemplateIdentityInput[] | null;
  projectManagedIdentities?: TProjectTemplateProjectManagedIdentity[] | null;
};

// For members, undefined keeps them and null removes them all.
export type TUpdateProjectTemplateInput = Partial<Omit<TCreateProjectTemplateInput, "type">>;

// What project create copies from a template: the view plus the roles as stored, permissions packed.
export type TProjectTemplateForProject = TProjectTemplateView & {
  packedRoles: { slug: string; name: string; permissions: unknown[] }[];
};

export type TProjectTemplateService = {
  listTemplates(input: { actor: TActorContext; type?: ProjectType }): Promise<TProjectTemplateView[]>;
  getTemplateById(input: { actor: TActorContext; templateId: string }): Promise<TProjectTemplateForProject>;
  getTemplateByName(input: { actor: TActorContext; name: string }): Promise<TProjectTemplateForProject>;
  createTemplate(input: { actor: TActorContext; template: TCreateProjectTemplateInput }): Promise<TProjectTemplateView>;
  updateTemplate(input: {
    actor: TActorContext;
    templateId: string;
    changes: TUpdateProjectTemplateInput;
  }): Promise<TProjectTemplateView>;
  // Returns the template as it was.
  deleteTemplate(input: { actor: TActorContext; templateId: string }): Promise<TProjectTemplateView>;
};

const planRefusal = (verb: string, noun = "project template") =>
  `Failed to ${verb} ${noun} due to plan restriction. Upgrade plan to access project templates.`;

type TPlan = Awaited<ReturnType<TLicenseService["getPlan"]>>;

const environmentLimitOf = (plan: TPlan): TProjectTemplateEnvironmentLimit => ({
  exceeds: (count) => plan.exceeds(PlanLimit.Environments, count, 0),
  limit: plan.limit(PlanLimit.Environments) ?? null
});

// Templates an org offers when creating a project: roles, environments and members a new project starts with.
export class ProjectTemplateService implements TProjectTemplateService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly projectTemplateStore: TProjectTemplateStore,
    private readonly transactionRunner: TTransactionRunner<TProjectManagementEeStores>,
    // Infisical Cloud caps how many Secrets Management templates an org tree holds; self-hosted has no cap.
    private readonly isCloud: boolean
  ) {}

  async listTemplates({ actor, type }: { actor: TActorContext; type?: ProjectType }) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });

    const templates = await this.projectTemplateStore.listByOrg({ orgId: actor.org.id, type });
    const views = await Promise.all(
      templates.map(async (template) => template.toView(await this.projectTemplateStore.findMembers(template.id)))
    );
    const defaults = (type ? [type] : Object.values(ProjectType)).map((projectType) =>
      ProjectTemplate.defaultView(actor.org.id, projectType)
    );
    return [...defaults, ...views];
  }

  async getTemplateById({ actor, templateId }: { actor: TActorContext; templateId: string }) {
    const template = await this.projectTemplateStore.findById(templateId);
    if (!template) throw new EntityNotFoundError({ message: `Could not find project template with ID ${templateId}` });
    return this.readForProject(actor, template);
  }

  // Applying a template to a new project uses it, so unlike reads and deletes it still needs the plan.
  async getTemplateByName({ actor, name }: { actor: TActorContext; name: string }) {
    await this.assertPlan(actor, planRefusal("access"));
    const template = await this.projectTemplateStore.findByName({ orgId: actor.org.id, name });
    if (!template) throw new EntityNotFoundError({ message: `Could not find project template with Name "${name}"` });
    return this.readForProject(actor, template);
  }

  async createTemplate({ actor, template: input }: { actor: TActorContext; template: TCreateProjectTemplateInput }) {
    const plan = await this.assertPlan(actor, planRefusal("create"));
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Create, subject: OrgPermissionSubjects.ProjectTemplates });

    const { roles, environments, users, groups, identities, projectManagedIdentities, type } = input;
    ProjectTemplate.assertValidContent({ type, roles, environments, action: "create" }, environmentLimitOf(plan));

    if (await this.projectTemplateStore.findByName({ orgId: actor.org.id, name: input.name })) {
      throw new RuleViolationError({ message: `A project template with the name "${input.name}" already exists.` });
    }

    const members = await this.resolveMembers(actor.org.id, { users, groups, identities }, roles);
    if (projectManagedIdentities?.length) ProjectTemplate.assertProjectManagedIdentityNames(projectManagedIdentities);

    const template = ProjectTemplate.create({ ...input, orgId: actor.org.id });
    const templateCap =
      this.isCloud && type === ProjectType.SecretManager ? plan.limit(PlanLimit.SecretsProjectTemplatesPerOrg) : null;
    const created = await this.transactionRunner.run(async ({ stores }) => {
      if (templateCap !== null && templateCap !== undefined) {
        // The cap spans the root org and its sub-orgs, so sub-orgs cannot multiply it.
        const used = await stores.projectTemplateStore.countByTypeInOrgTree({
          rootOrgId: actor.org.rootOrgId,
          type: ProjectType.SecretManager
        });
        if (used + 1 > templateCap) {
          throw new RuleViolationError({
            name: "ResourceLimitExceeded",
            message: `Your organization and its sub-organizations already have the maximum of ${templateCap} Secrets Management project templates. Delete templates you no longer use before creating another.`
          });
        }
      }
      const stored = await stores.projectTemplateStore.insert(template);
      await stores.projectTemplateStore.replaceMembers(stored.id, members);
      return stored;
    });
    return created.toView(await this.projectTemplateStore.findMembers(created.id, { readFrom: ReadFrom.Primary }));
  }

  async updateTemplate({
    actor,
    templateId,
    changes
  }: {
    actor: TActorContext;
    templateId: string;
    changes: TUpdateProjectTemplateInput;
  }) {
    const plan = await this.assertPlan(actor, planRefusal("update"));
    // From the primary: save writes back every field, so a lagging replica's copy would undo a change just made.
    const template = await this.projectTemplateStore.findById(templateId, { readFrom: ReadFrom.Primary });
    if (!template) throw new EntityNotFoundError({ message: `Could not find project template with ID ${templateId}` });
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId: template.orgId });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.ProjectTemplates });

    const { name, description, roles, environments, users, groups, identities, projectManagedIdentities } = changes;
    ProjectTemplate.assertValidContent(
      { type: template.type, roles, environments, action: "update" },
      environmentLimitOf(plan)
    );
    if (roles) template.assertRemovableRoles(roles, await this.projectTemplateStore.findMembers(templateId));

    const members = await this.resolveMembers(
      template.orgId,
      { users, groups, identities },
      roles ?? template.packedRoles
    );
    if (projectManagedIdentities) {
      ProjectTemplate.assertProjectManagedIdentityNames(
        projectManagedIdentities,
        template.projectManagedIdentities.map((identity) => identity.name)
      );
    }
    if (name && template.name !== name) {
      if (await this.projectTemplateStore.findByName({ orgId: template.orgId, name })) {
        throw new RuleViolationError({ message: `A project template with the name "${name}" already exists.` });
      }
    }

    const isRowChanged = template.change({ name, description, roles, environments, projectManagedIdentities });
    const updated = await this.transactionRunner.run(async ({ stores }) => {
      const stored = isRowChanged ? await stores.projectTemplateStore.save(template) : template;
      await stores.projectTemplateStore.replaceMembers(templateId, members);
      return stored;
    });
    return updated.toView(await this.projectTemplateStore.findMembers(templateId, { readFrom: ReadFrom.Primary }));
  }

  async deleteTemplate({ actor, templateId }: { actor: TActorContext; templateId: string }) {
    const template = await this.projectTemplateStore.findById(templateId);
    if (!template) throw new EntityNotFoundError({ message: `Could not find project template with ID ${templateId}` });
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId: template.orgId });
    permission.assert({ action: OrgPermissionActions.Delete, subject: OrgPermissionSubjects.ProjectTemplates });

    const members = await this.projectTemplateStore.findMembers(templateId);
    const deleted = await this.projectTemplateStore.deleteById(templateId);
    if (!deleted) throw new EntityNotFoundError({ message: `Could not find project template with ID ${templateId}` });
    return deleted.toView(members);
  }

  private async assertPlan(actor: TActorContext, message: string): Promise<TPlan> {
    const plan = await this.licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.ProjectTemplates)) throw new RuleViolationError({ message });
    return plan;
  }

  private async readForProject(actor: TActorContext, template: ProjectTemplate): Promise<TProjectTemplateForProject> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId: template.orgId });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });
    const view = template.toView(await this.projectTemplateStore.findMembers(template.id));
    return { ...view, packedRoles: template.packedRoles };
  }

  // Resolves each member kind given to the org's own records, refusing anyone outside the org and any role the
  // template doesn't offer. A kind left undefined stays as it is; null clears it.
  private async resolveMembers(
    orgId: string,
    {
      users,
      groups,
      identities
    }: {
      users?: TProjectTemplateUserInput[] | null;
      groups?: TProjectTemplateGroupInput[] | null;
      identities?: TProjectTemplateIdentityInput[] | null;
    },
    templateRoles: { slug: string }[]
  ): Promise<TProjectTemplateMemberWrites> {
    const members: TProjectTemplateMemberWrites = {};

    if (users) {
      const found = await this.projectTemplateStore.findOrgUserMemberships({
        orgId,
        usernames: users.map((user) => user.username)
      });
      const byUsername = new Map(found.map((member) => [member.username.toLowerCase(), member]));
      const invalid = users.filter((user) => !byUsername.has(user.username.toLowerCase()));
      if (invalid.length) {
        throw new RuleViolationError({
          message: `The following users are not members of this organization: ${invalid.map((u) => u.username).join(", ")}`
        });
      }
      ProjectTemplate.assertMemberRoles(
        users.map((user) => ({ label: user.username, roles: user.roles })),
        "User",
        templateRoles
      );
      members.users = users.map((user) => ({
        membershipId: byUsername.get(user.username.toLowerCase())!.membershipId,
        roles: user.roles
      }));
    } else if (users === null) {
      members.users = [];
    }

    if (groups) {
      const found = await this.projectTemplateStore.findOrgGroups({
        orgId,
        slugs: groups.map((group) => group.groupSlug.toLowerCase())
      });
      const bySlug = new Map(found.map((group) => [group.slug.toLowerCase(), group.id]));
      const invalid = groups.filter((group) => !bySlug.has(group.groupSlug.toLowerCase()));
      if (invalid.length) {
        throw new RuleViolationError({
          message: `The following groups do not exist in this organization: ${invalid.map((g) => g.groupSlug).join(", ")}`
        });
      }
      ProjectTemplate.assertMemberRoles(
        groups.map((group) => ({ label: group.groupSlug, roles: group.roles })),
        "Group",
        templateRoles
      );
      members.groups = groups.map((group) => ({
        groupId: bySlug.get(group.groupSlug.toLowerCase())!,
        roles: group.roles
      }));
    } else if (groups === null) {
      members.groups = [];
    }

    if (identities) {
      const found = await this.projectTemplateStore.findOrgIdentities({
        orgId,
        identityIds: identities.map((identity) => identity.identityId)
      });
      const foundIds = new Set(found.map((identity) => identity.id));
      const invalid = identities.filter((identity) => !foundIds.has(identity.identityId));
      if (invalid.length) {
        throw new RuleViolationError({
          message: `The following identities do not exist in this organization: ${invalid.map((i) => i.identityId).join(", ")}`
        });
      }
      ProjectTemplate.assertMemberRoles(
        identities.map((identity) => ({ label: identity.identityId, roles: identity.roles })),
        "Identity",
        templateRoles
      );
      members.identities = identities.map((identity) => ({ identityId: identity.identityId, roles: identity.roles }));
    } else if (identities === null) {
      members.identities = [];
    }

    return members;
  }
}
