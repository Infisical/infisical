import { MongoAbility, RawRuleOf } from "@casl/ability";

import { AccessScope, ProjectType, RESOURCE_SCOPE } from "@app/db/schemas";
import { type TActorContext, Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { ActorGrants, RuleIdentity, RuleSet } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { Identity } from "@app/domains/platform/machine-identities/ce/module";
import { FakeIdentityService } from "@app/domains/platform/machine-identities/ce/testing/fake-identity-service";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  Project,
  ProjectPermission,
  ProjectPermissionActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSet,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";
import { FakeSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/testing/fake-secrets-permission-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { InMemoryProjectPrivilegeLookupStore } from "../../testing/in-memory-project-privilege-lookup-store";
import { ProjectPrivilegeService } from "./service";

type Rule = RawRuleOf<MongoAbility<ProjectPermissionSet>>;

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";
const ACTOR_ID = "actor-user";
const TARGET_ID = "target-user";
const IDENTITY_ID = "target-identity";

const readSecrets: Rule[] = [
  { subject: ProjectPermissionSub.Secrets, action: [ProjectPermissionSecretActions.ReadValue] }
];
const readEnvironments: Rule[] = [
  { subject: ProjectPermissionSub.Environments, action: [ProjectPermissionActions.Read] }
];

const grantMembers: Rule = {
  action: [
    ProjectPermissionMemberActions.Read,
    ProjectPermissionMemberActions.Edit,
    ProjectPermissionMemberActions.AssignAdditionalPrivileges
  ],
  subject: ProjectPermissionSub.Member
};
const grantIdentities: Rule = {
  action: [
    ProjectPermissionIdentityActions.Read,
    ProjectPermissionIdentityActions.Edit,
    ProjectPermissionIdentityActions.AssignAdditionalPrivileges
  ],
  subject: ProjectPermissionSub.Identity
};

const actorContext = (shouldUseNewPrivilegeSystem = true) =>
  ({
    principal: { type: ActorType.USER, id: ACTOR_ID, authMethod: null },
    org: { id: ORG_ID, rootOrgId: ORG_ID, shouldUseNewPrivilegeSystem }
  }) as unknown as TActorContext;

// A permission that also says which actors hold a direct project membership, as a resolved one does.
const permissionOf = (rules: Rule[], directMembers: { type: ActorType; id: string }[], usesNewPrivilegeSystem = true) =>
  Object.defineProperty(
    ProjectPermission.build({
      rules: RuleSet.of(rules),
      project: Project.restore({
        id: PROJECT_ID,
        name: "Payments",
        slug: "payments",
        orgId: ORG_ID,
        type: ProjectType.SecretManager,
        enforceEncryptedSecretManagerSecretMetadata: false
      }),
      grants: ActorGrants.empty(),
      principal: { type: ActorType.USER, id: ACTOR_ID, authMethod: null } as TActorContext["principal"],
      identity: RuleIdentity.create({ id: ACTOR_ID, username: "", metadata: {} }),
      usesNewPrivilegeSystem
    }),
    "memberships",
    { value: directMembers.map((actor) => ({ actor })) }
  );

const setup = ({
  actorRules = [grantMembers, grantIdentities],
  targetIsMember = true,
  allowsAdditionalPrivileges = true,
  usesNewPrivilegeSystem = true,
  targetFolderGrantRules = []
}: {
  actorRules?: Rule[];
  targetIsMember?: boolean;
  allowsAdditionalPrivileges?: boolean;
  usesNewPrivilegeSystem?: boolean;
  targetFolderGrantRules?: Rule[];
} = {}) => {
  const accessControl = buildAccessControl();
  const projectsService = new FakeProjectsService();
  projectsService.rows.set(PROJECT_ID, {
    id: PROJECT_ID,
    orgId: ORG_ID,
    name: "Payments",
    slug: "payments",
    type: ProjectType.SecretManager,
    isLegacyAdditionalPrivilegesEnabled: allowsAdditionalPrivileges
  });
  const lookupStore = new InMemoryProjectPrivilegeLookupStore();
  lookupStore.addUser(TARGET_ID, { username: "target", email: "target@example.com", superAdmin: false });
  const identityService = new FakeIdentityService();
  void identityService.identityStore.insert(
    Identity.restore({
      id: IDENTITY_ID,
      name: "deployer",
      orgId: ORG_ID,
      projectId: null,
      hasDeleteProtection: false,
      isDisabled: false,
      authMethod: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      version: "1"
    })
  );

  const targetMembers = targetIsMember ? [Actor.user(TARGET_ID), Actor.identity(IDENTITY_ID)] : [];
  const actorPermission = permissionOf(actorRules, [Actor.user(ACTOR_ID)], usesNewPrivilegeSystem);
  const targetPermission = permissionOf([], targetMembers, usesNewPrivilegeSystem);
  const targetPermissionWithFolderGrants = permissionOf(targetFolderGrantRules, targetMembers, usesNewPrivilegeSystem);
  const projectPermissionService = {
    getProjectPermission: async ({ actor }: { actor: TActorContext }) =>
      actor.principal.id === ACTOR_ID ? actorPermission : targetPermission
  } as unknown as TProjectPermissionService;
  const secretsPermissionService = new FakeSecretsPermissionService();
  secretsPermissionService.getProjectPermissionWithFolderGrants = async ({ actor }: { actor: TActorContext }) =>
    actor.principal.id === ACTOR_ID ? actorPermission : targetPermissionWithFolderGrants;
  const actorContextService = {
    forPrincipal: async ({ principal }: { principal: unknown }) =>
      ({ principal, org: { id: ORG_ID } }) as unknown as TActorContext,
    forSession: async ({ principal }: { principal: unknown }) =>
      ({ principal, org: { id: ORG_ID } }) as unknown as TActorContext
  } as unknown as TActorContextService;

  const licenseService = new FakeLicenseService();
  const service = new ProjectPrivilegeService(
    projectPermissionService,
    projectsService,
    actorContextService,
    accessControl.membershipService,
    accessControl.privilegeService,
    lookupStore,
    identityService,
    secretsPermissionService,
    licenseService
  );
  const seedMembers = async () => {
    if (!targetIsMember) return;
    await accessControl.seed.membership({
      scope: AccessScope.Project,
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      actor: { userId: TARGET_ID }
    });
    await accessControl.seed.membership({
      scope: AccessScope.Project,
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      actor: { identityId: IDENTITY_ID }
    });
  };
  return { service, accessControl, seedMembers, licenseService };
};

const user = Actor.user(TARGET_ID);
const identity = Actor.identity(IDENTITY_ID);

const create = (
  service: ProjectPrivilegeService,
  permissions: unknown,
  {
    target = user,
    name = "extra",
    actor = actorContext()
  }: { target?: typeof user | typeof identity; name?: string; actor?: TActorContext } = {}
) =>
  service.createPrivilege({
    actor,
    projectId: PROJECT_ID,
    target,
    name,
    permissions,
    temporary: { isTemporary: false }
  });

describe("ProjectPrivilegeService.createPrivilege", () => {
  test("should store the privilege for a project member and return its rules unpacked", async () => {
    // Setup
    const { service, accessControl } = setup();

    // Action
    const privilege = await create(service, readSecrets);

    // Assert
    expect(privilege).toEqual(
      expect.objectContaining({ name: "extra", actorUserId: TARGET_ID, projectId: PROJECT_ID, isTemporary: false })
    );
    expect(privilege.permissions).toEqual([expect.objectContaining(readSecrets[0])]);
    const stored = await accessControl.privilegeService.listPrivileges({
      projectId: PROJECT_ID,
      actor: Actor.user(TARGET_ID)
    });
    expect(stored.map((row) => row.id)).toEqual([privilege.id]);
  });

  test("should set the end time from the start time and range of a temporary privilege", async () => {
    // Setup
    const { service } = setup();

    // Action
    const privilege = await service.createPrivilege({
      actor: actorContext(),
      projectId: PROJECT_ID,
      target: identity,
      name: "temporary",
      permissions: readSecrets,
      temporary: { isTemporary: true, temporaryRange: "1h", temporaryAccessStartTime: "2030-01-01T00:00:00.000Z" }
    });

    // Assert
    expect(privilege.actorIdentityId).toBe(IDENTITY_ID);
    expect(privilege.temporaryAccessEndTime?.toISOString()).toBe("2030-01-01T01:00:00.000Z");
  });

  test("should refuse a second privilege with the same name for the same member", async () => {
    // Setup
    const { service } = setup();
    await create(service, readSecrets, { name: "dup" });

    // Action
    const result = create(service, readEnvironments, { name: "dup" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Additional privilege with name dup exists" })
    );
  });

  test("should refuse on a project that turned additional privileges off, and store nothing", async () => {
    // Setup
    const { service, accessControl } = setup({ allowsAdditionalPrivileges: false });

    // Action
    const result = create(service, readSecrets);

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Additional privileges are not available for project 'Payments'. Use project roles or folder access controls instead."
      })
    );
    expect(
      await accessControl.privilegeService.listPrivileges({ projectId: PROJECT_ID, actor: Actor.user(TARGET_ID) })
    ).toEqual([]);
  });

  test("should refuse an actor who can't edit members before looking at the project", async () => {
    // Setup
    const { service } = setup({
      actorRules: [{ action: ProjectPermissionMemberActions.Read, subject: ProjectPermissionSub.Member }],
      allowsAdditionalPrivileges: false
    });

    // Action
    const result = create(service, readSecrets);

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should refuse a target with no direct project membership", async () => {
    // Setup
    const { service } = setup({ targetIsMember: false });

    // Action
    const result = create(service, readSecrets);

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Actor doesn't have membership" }));
  });

  test("should refuse rules that template anything but the identity's own attributes", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = create(service, [
      { subject: ProjectPermissionSub.Secrets, action: ["read"], conditions: { secretPath: "{{ user.email }}" } }
    ]);

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Template sanitization failed: Additional Privilege Create" })
    );
  });
});

describe("ProjectPrivilegeService grant bounds under the new privilege system", () => {
  const expectBoundaryRefusal = async (result: Promise<unknown>) => {
    const error = await result.then(
      () => null,
      (err: unknown) => err
    );
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect((error as PermissionDeniedError).isBoundaryRefusal).toBe(true);
  };

  test("should let an unconditional grant give any subject", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = create(service, readSecrets);

    // Assert
    await expect(result).resolves.toEqual(expect.objectContaining({ name: "extra" }));
  });

  test("should block the subject a forbid scoped by assignableSubject names, and only that one", async () => {
    // Setup
    const { service } = setup({
      actorRules: [
        grantMembers,
        {
          inverted: true,
          action: ProjectPermissionMemberActions.AssignAdditionalPrivileges,
          subject: ProjectPermissionSub.Member,
          conditions: { assignableSubject: ProjectPermissionSub.Secrets }
        }
      ]
    });

    // Action
    const blocked = create(service, readSecrets, { name: "secrets" });
    const allowed = create(service, readEnvironments, { name: "environments" });

    // Assert
    await expectBoundaryRefusal(blocked);
    await expect(allowed).resolves.toEqual(expect.objectContaining({ name: "environments" }));
  });

  test("should block the action a forbid scoped by assignableAction names, and only that one", async () => {
    // Setup
    const { service } = setup({
      actorRules: [
        grantMembers,
        {
          inverted: true,
          action: ProjectPermissionMemberActions.AssignAdditionalPrivileges,
          subject: ProjectPermissionSub.Member,
          conditions: {
            assignableAction: `${ProjectPermissionSub.Secrets}:${ProjectPermissionSecretActions.ReadValue}`
          }
        }
      ]
    });

    // Action
    const blocked = create(service, readSecrets, { name: "read-value" });
    const allowed = create(
      service,
      [{ subject: ProjectPermissionSub.Secrets, action: [ProjectPermissionSecretActions.DescribeSecret] }],
      { name: "describe" }
    );

    // Assert
    await expectBoundaryRefusal(blocked);
    await expect(allowed).resolves.toEqual(expect.objectContaining({ name: "describe" }));
  });

  test("should not let an allow on the older grant-privileges action override a forbid on the new one", async () => {
    // Setup
    const { service } = setup({
      actorRules: [
        grantMembers,
        { action: ProjectPermissionMemberActions.GrantPrivileges, subject: ProjectPermissionSub.Member },
        {
          inverted: true,
          action: ProjectPermissionMemberActions.AssignAdditionalPrivileges,
          subject: ProjectPermissionSub.Member,
          conditions: { assignableSubject: ProjectPermissionSub.Secrets }
        }
      ]
    });

    // Action
    const blocked = create(service, readSecrets, { name: "secrets" });
    const allowed = create(service, readEnvironments, { name: "environments" });

    // Assert
    await expectBoundaryRefusal(blocked);
    await expect(allowed).resolves.toEqual(expect.objectContaining({ name: "environments" }));
  });

  test("should not let an allow on the older action override a forbid on the target's email", async () => {
    // Setup
    const { service } = setup({
      actorRules: [
        grantMembers,
        { action: ProjectPermissionMemberActions.GrantPrivileges, subject: ProjectPermissionSub.Member },
        {
          inverted: true,
          action: ProjectPermissionMemberActions.AssignAdditionalPrivileges,
          subject: ProjectPermissionSub.Member,
          conditions: { userEmail: "target@example.com" }
        }
      ]
    });

    // Action
    const result = create(service, readEnvironments);

    // Assert
    await expectBoundaryRefusal(result);
  });

  test("should enforce a forbid on the older action when the new action is allowed", async () => {
    // Setup
    const { service } = setup({
      actorRules: [
        grantMembers,
        {
          inverted: true,
          action: ProjectPermissionMemberActions.GrantPrivileges,
          subject: ProjectPermissionSub.Member,
          conditions: { assignableSubject: ProjectPermissionSub.Secrets }
        }
      ]
    });

    // Action
    const blocked = create(service, readSecrets, { name: "secrets" });
    const allowed = create(service, readEnvironments, { name: "environments" });

    // Assert
    await expectBoundaryRefusal(blocked);
    await expect(allowed).resolves.toEqual(expect.objectContaining({ name: "environments" }));
  });

  test("should check an update without new rules against the rules the privilege already holds", async () => {
    // Setup
    const { service, accessControl } = setup({
      actorRules: [
        grantMembers,
        {
          inverted: true,
          action: ProjectPermissionMemberActions.AssignAdditionalPrivileges,
          subject: ProjectPermissionSub.Member,
          conditions: { assignableSubject: ProjectPermissionSub.Secrets }
        }
      ]
    });
    const held = await accessControl.privilegeService.createPrivilege({
      projectId: PROJECT_ID,
      actor: Actor.user(TARGET_ID),
      name: "held",
      rules: readSecrets,
      isTemporary: false
    });

    // Action
    const result = service.updatePrivilege({
      actor: actorContext(),
      projectId: PROJECT_ID,
      target: user,
      privilegeId: held.id,
      changes: { name: "renamed" }
    });

    // Assert
    await expectBoundaryRefusal(result);
    const [unchanged] = await accessControl.privilegeService.listPrivileges({
      projectId: PROJECT_ID,
      actor: Actor.user(TARGET_ID)
    });
    expect(unchanged.name).toBe("held");
  });
});

describe("ProjectPrivilegeService grant bounds under the legacy privilege system", () => {
  test("should refuse an actor who lacks the secret access the target holds through a folder grant", async () => {
    // Setup
    const { service, seedMembers } = setup({
      actorRules: [grantMembers, grantIdentities],
      usesNewPrivilegeSystem: false,
      targetFolderGrantRules: readSecrets
    });
    await seedMembers();

    // Action
    const result = create(service, readEnvironments, { actor: actorContext(false) });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should let an actor who holds everything the target holds grant on top of it", async () => {
    // Setup
    const { service, seedMembers } = setup({
      actorRules: [grantMembers, grantIdentities, ...readSecrets, ...readEnvironments],
      usesNewPrivilegeSystem: false,
      targetFolderGrantRules: readSecrets
    });
    await seedMembers();

    // Action
    const result = create(service, readEnvironments, { actor: actorContext(false) });

    // Assert
    await expect(result).resolves.toEqual(expect.objectContaining({ name: "extra" }));
  });
});

describe("ProjectPrivilegeService reads and deletes", () => {
  test("should list, get by name and delete a member's privilege", async () => {
    // Setup
    const { service, seedMembers } = setup();
    await seedMembers();
    const created = await create(service, readSecrets, { target: identity, name: "deployer-extra" });
    const input = { actor: actorContext(), projectId: PROJECT_ID, target: identity };

    // Action
    const listed = await service.listPrivileges(input);
    const byName = await service.getPrivilegeByName({ ...input, name: "deployer-extra" });
    const deleted = await service.deletePrivilege({ ...input, privilegeId: created.id });
    const afterDelete = await service.listPrivileges(input);

    // Assert
    expect(listed.map((privilege) => privilege.id)).toEqual([created.id]);
    expect(byName.id).toBe(created.id);
    expect(deleted.id).toBe(created.id);
    expect(afterDelete).toEqual([]);
  });

  test("should refuse to read the privileges of an actor who isn't a project member", async () => {
    // Setup
    const { service } = setup();

    // Action
    const result = service.listPrivileges({ actor: actorContext(), projectId: PROJECT_ID, target: user });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Actor doesn't have membership" }));
  });

  test("should read the privileges of a target whose only row in the project is a resource membership", async () => {
    // Setup
    const { service, accessControl } = setup();
    await accessControl.seed.membership({
      scope: RESOURCE_SCOPE,
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      resourceType: "pam-folder",
      resourceId: "folder-1",
      actor: { userId: TARGET_ID }
    });

    // Action
    const listed = await service.listPrivileges({ actor: actorContext(), projectId: PROJECT_ID, target: user });

    // Assert
    expect(listed).toEqual([]);
  });

  test("should answer not found for another member's privilege id", async () => {
    // Setup
    const { service, seedMembers } = setup();
    await seedMembers();
    const usersPrivilege = await create(service, readSecrets, { target: user, name: "users" });

    // Action
    const result = service.getPrivilege({
      actor: actorContext(),
      projectId: PROJECT_ID,
      target: identity,
      privilegeId: usersPrivilege.id
    });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Additional privilege with id ${usersPrivilege.id} doesn't exist` })
    );
  });

  test("should resolve only a user's project membership in the caller's org", async () => {
    // Setup
    const { service, accessControl } = setup();
    const projectMembership = await accessControl.seed.membership({
      scope: AccessScope.Project,
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      actor: { userId: TARGET_ID }
    });
    const identityMembership = await accessControl.seed.membership({
      scope: AccessScope.Project,
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      actor: { identityId: IDENTITY_ID }
    });

    // Action
    const resolved = await service.findUserProjectMembership({ orgId: ORG_ID, membershipId: projectMembership.id });
    const otherOrg = service.findUserProjectMembership({ orgId: "org-2", membershipId: projectMembership.id });
    const notAUser = service.findUserProjectMembership({ orgId: ORG_ID, membershipId: identityMembership.id });

    // Assert
    expect(resolved).toEqual({ userId: TARGET_ID, projectId: PROJECT_ID });
    await expect(otherOrg).rejects.toThrow(
      new EntityNotFoundError({ message: `Membership with id ${projectMembership.id} not found` })
    );
    await expect(notAUser).rejects.toThrow(EntityNotFoundError);
  });
});

describe("ProjectPrivilegeService user privileges by id", () => {
  const LINKED = { isLinkedToAccessApproval: true, accessApprovalRequestId: "request-1", policyApproverUserIds: [] };

  test("should update, read and delete a user's privilege from its id alone, naming its user and project", async () => {
    // Setup
    const { service, seedMembers } = setup();
    await seedMembers();
    const created = await create(service, readSecrets);
    const input = { actor: actorContext(), privilegeId: created.id };

    // Action
    const updated = await service.updateUserPrivilege({ ...input, changes: { name: "renamed" } });
    const read = await service.getUserPrivilege(input);
    const deleted = await service.deleteUserPrivilege(input);

    // Assert
    expect(updated).toMatchObject({ id: created.id, name: "renamed", userId: TARGET_ID, projectId: PROJECT_ID });
    expect(read).toMatchObject({ id: created.id, name: "renamed", userId: TARGET_ID, projectId: PROJECT_ID });
    expect(deleted).toMatchObject({ id: created.id, userId: TARGET_ID, projectId: PROJECT_ID });
    await expect(service.getUserPrivilege(input)).rejects.toThrow(EntityNotFoundError);
  });

  test("should refuse changing or deleting a privilege an access approval request created", async () => {
    // Setup
    const { service, accessControl, seedMembers } = setup();
    await seedMembers();
    const created = await create(service, readSecrets);
    accessControl.privilegeStore.approvals.set(created.id, LINKED);
    const input = { actor: actorContext(), privilegeId: created.id };

    // Action
    const update = service.updateUserPrivilege({ ...input, changes: { name: "renamed" } });
    const remove = service.deleteUserPrivilege(input);

    // Assert
    await expect(update).rejects.toThrow(
      new RuleViolationError({ message: "Cannot update a privilege that was created from an access approval request" })
    );
    await expect(remove).rejects.toThrow(
      new RuleViolationError({ message: "Cannot delete a privilege that was created from an access approval request" })
    );
  });

  test("should answer an identity's privilege as not found on the user methods", async () => {
    // Setup
    const { service, seedMembers } = setup();
    await seedMembers();
    const created = await create(service, readSecrets, { target: identity });

    // Action
    const result = service.getUserPrivilege({ actor: actorContext(), privilegeId: created.id });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Privilege with id ${created.id} not found` })
    );
  });
});

describe("ProjectPrivilegeService.createPrivilege privilege cap", () => {
  test("should refuse a privilege past the cap, counting only that actor's privileges in the project", async () => {
    // Setup
    const { service, seedMembers, licenseService } = setup();
    await seedMembers();
    licenseService.setPlan(ORG_ID, { platformPrivilegesPerMembershipLimit: 2 });
    await create(service, readSecrets, { name: "first" });
    await create(service, readSecrets, { name: "second" });
    await create(service, readSecrets, { name: "identity-one", target: identity });

    // Action
    const refused = create(service, readSecrets, { name: "third" });
    const allowed = await create(service, readSecrets, { name: "identity-two", target: identity });

    // Assert
    await expect(refused).rejects.toMatchObject({
      name: "ResourceLimitExceeded",
      message:
        "This user already has the maximum of 2 additional privileges in this project. Delete privileges they no longer need before creating another.",
      details: { max: 2, used: 2 }
    });
    expect(allowed.name).toBe("identity-two");
  });

  test("should not count privileges when the plan has no cap", async () => {
    // Setup
    const { service, seedMembers, accessControl } = setup();
    await seedMembers();
    const count = vi.spyOn(accessControl.privilegeStore, "countForActor");

    // Action
    await create(service, readSecrets);

    // Assert
    expect(count).not.toHaveBeenCalled();
  });
});
