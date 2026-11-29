import { MongoAbility, RawRuleOf } from "@casl/ability";

import { AccessScope, RESOURCE_SCOPE } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { ActorPermission, ActorRef } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import {
  ProjectPermission,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { FolderGrantPermissionsRegistration } from "../../../ce/services/helpers/folder-grant-permissions-registration";
import { InMemoryProjectPrivilegeLookupStore } from "../../testing/in-memory-project-privilege-lookup-store";
import { ProjectPrivilegeService } from "./service";

type Rule = RawRuleOf<MongoAbility<ProjectPermissionSet>>;

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";
const ACTOR_ID = "actor-user";
const TARGET_ID = "target-user";
const IDENTITY_ID = "target-identity";

const readSecrets = [{ subject: ProjectPermissionSub.Secrets, action: [ProjectPermissionSecretActions.ReadValue] }];
const readEnvironments = [{ subject: ProjectPermissionSub.Environments, action: ["read"] }];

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
const permissionOf = (rules: Rule[], directMembers: { type: ActorType; id: string }[]) =>
  Object.assign(ActorPermission.of<ProjectPermissionSet>({ rules, usesNewPrivilegeSystem: true }), {
    memberships: directMembers.map((actor) => ({ actor }))
  }) as unknown as ProjectPermission;

const setup = ({
  actorRules = [grantMembers, grantIdentities],
  targetIsMember = true,
  allowsAdditionalPrivileges = true
}: { actorRules?: Rule[]; targetIsMember?: boolean; allowsAdditionalPrivileges?: boolean } = {}) => {
  const accessControl = buildAccessControl();
  const lookupStore = new InMemoryProjectPrivilegeLookupStore();
  lookupStore.addProject({
    id: PROJECT_ID,
    orgId: ORG_ID,
    name: "Payments",
    slug: "payments",
    allowsAdditionalPrivileges
  });
  lookupStore.addUser(TARGET_ID, { username: "target", email: "target@example.com", superAdmin: false });
  lookupStore.addIdentity(IDENTITY_ID, { name: "deployer" });

  const targetMembers = targetIsMember
    ? [
        { type: ActorType.USER, id: TARGET_ID },
        { type: ActorType.IDENTITY, id: IDENTITY_ID }
      ]
    : [];
  const actorPermission = permissionOf(actorRules, [{ type: ActorType.USER, id: ACTOR_ID }]);
  const targetPermission = permissionOf([], targetMembers);
  const folderGrantPermissions = new FolderGrantPermissionsRegistration();
  folderGrantPermissions.register({
    getProjectPermissionWithFolderGrants: async ({ actor }) =>
      actor.principal.id === ACTOR_ID ? actorPermission : targetPermission
  });
  const actorContextService = {
    forPrincipal: async ({ principal }: { principal: unknown }) =>
      ({ principal, org: { id: ORG_ID } }) as unknown as TActorContext,
    forSession: async ({ principal }: { principal: unknown }) =>
      ({ principal, org: { id: ORG_ID } }) as unknown as TActorContext
  };

  const service = new ProjectPrivilegeService(
    folderGrantPermissions,
    actorContextService,
    accessControl.membershipService,
    accessControl.privilegeService,
    lookupStore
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
  return { service, accessControl, seedMembers };
};

const user = { type: ActorType.USER as const, id: TARGET_ID };
const identity = { type: ActorType.IDENTITY as const, id: IDENTITY_ID };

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
      actor: ActorRef.user(TARGET_ID)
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
      await accessControl.privilegeService.listPrivileges({ projectId: PROJECT_ID, actor: ActorRef.user(TARGET_ID) })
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

// Cases carried over from the legacy grant validation tests.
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
      actor: ActorRef.user(TARGET_ID),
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
      actor: ActorRef.user(TARGET_ID)
    });
    expect(unchanged.name).toBe("held");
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

describe("FolderGrantPermissionsRegistration", () => {
  test("should refuse to answer before Secrets registers, and refuse a second registration", async () => {
    // Setup
    const registration = new FolderGrantPermissionsRegistration();
    const permissions = { getProjectPermissionWithFolderGrants: async () => ({}) as ProjectPermission };

    // Action
    let beforeRegistering: unknown;
    try {
      await registration.getProjectPermissionWithFolderGrants({ actor: actorContext(), projectId: PROJECT_ID });
    } catch (error) {
      beforeRegistering = error;
    }
    registration.register(permissions);
    const registerAgain = () => registration.register(permissions);

    // Assert
    expect((beforeRegistering as Error).message).toContain("never registered");
    expect(registerAgain).toThrow("already registered");
  });
});
