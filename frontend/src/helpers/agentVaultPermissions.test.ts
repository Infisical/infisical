import { createMongoAbility, MongoAbility, RawRuleOf } from "@casl/ability";
import { describe, expect, it, vi } from "vitest";

import {
  ProjectPermissionActions,
  ProjectPermissionAgentVaultAccessBundleActions,
  ProjectPermissionAgentVaultServiceActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionAgentVaultSkillActions,
  ProjectPermissionIdentityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionSet,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext";
import { AgentVaultSessionScope } from "@app/hooks/api/agentVault/enums";
import { conditionsMatcher } from "@app/hooks/api/roles/permission-matcher";

import {
  agentVaultSessionListScope,
  canListAgentVaultSkills,
  agentVaultStartSessionDeniedReason,
  canAddServiceToAgentVaultBundle,
  canAddSkillToAgentVaultBundle,
  canPickAgentVaultService,
  canPickAgentVaultSkill,
  canReadEveryAgentVaultMember,
  canUseAgentVaultAccessBundle,
  canUseAgentVaultAccessBundles,
  canUseAgentVaultService,
  canUseAgentVaultSkill,
  canUseAgentVaultSkills,
  canUseNewAgentVaultService,
  canUseNewAgentVaultSkill
} from "./agentVaultPermissions";

const BUNDLE = "4c3b6f0e-8f5c-4a0b-9a51-0d2b1c7e5f21";
const OTHER_BUNDLE = "9686cd1a-659d-48ad-b53c-ec27a39b0830";
const SERVICE = "e83db5d4-ca14-4e6b-bcbe-d38e61f7c796";
const OTHER_SERVICE = "8facda6c-9da5-41c6-a92f-21329dcd09ca";
const SKILL = "1f5a3bd4-04b0-4759-9bf9-006e9649c66d";

type TRule = RawRuleOf<MongoAbility<ProjectPermissionSet>>;

const abilityOf = (rules: TRule[]) =>
  createMongoAbility<ProjectPermissionSet>(rules, { conditionsMatcher });

const useBundle = (accessBundleId: string): TRule => ({
  action: ProjectPermissionAgentVaultAccessBundleActions.Use,
  subject: ProjectPermissionSub.AgentVaultAccessBundles,
  conditions: { accessBundleId: { $in: [accessBundleId] } }
});

const readEverything: TRule[] = [
  {
    action: ProjectPermissionAgentVaultAccessBundleActions.Read,
    subject: ProjectPermissionSub.AgentVaultAccessBundles
  },
  {
    action: ProjectPermissionAgentVaultServiceActions.Read,
    subject: ProjectPermissionSub.AgentVaultServices
  },
  {
    action: ProjectPermissionAgentVaultSkillActions.Read,
    subject: ProjectPermissionSub.AgentVaultSkills
  }
];

describe("what a session can carry", () => {
  it("leaves out what a role can only read", () => {
    const permission = abilityOf(readEverything);
    expect(canUseAgentVaultAccessBundle(permission, BUNDLE)).toBe(false);
    expect(
      canUseAgentVaultService(permission, { id: SERVICE, accessBundles: [{ id: BUNDLE }] })
    ).toBe(false);
    expect(canUseAgentVaultSkill(permission, { id: SKILL, accessBundles: [{ id: BUNDLE }] })).toBe(
      false
    );
    expect(canUseAgentVaultAccessBundles(permission)).toBe(false);
    expect(canUseAgentVaultSkills(permission)).toBe(false);
  });

  it("takes a service or skill a bundle the role uses holds", () => {
    const permission = abilityOf([...readEverything, useBundle(BUNDLE)]);
    expect(canUseAgentVaultAccessBundle(permission, BUNDLE)).toBe(true);
    expect(canUseAgentVaultAccessBundle(permission, OTHER_BUNDLE)).toBe(false);
    expect(
      canUseAgentVaultService(permission, { id: SERVICE, accessBundles: [{ id: BUNDLE }] })
    ).toBe(true);
    expect(
      canUseAgentVaultService(permission, { id: SERVICE, accessBundles: [{ id: OTHER_BUNDLE }] })
    ).toBe(false);
    expect(canUseAgentVaultSkill(permission, { id: SKILL, accessBundles: [{ id: BUNDLE }] })).toBe(
      true
    );
    expect(canUseAgentVaultSkills(permission)).toBe(true);
  });

  it("takes a service or skill the role uses by ID, in no bundle", () => {
    const permission = abilityOf([
      {
        action: ProjectPermissionAgentVaultServiceActions.Use,
        subject: ProjectPermissionSub.AgentVaultServices,
        conditions: { serviceId: { $in: [SERVICE] } }
      },
      {
        action: ProjectPermissionAgentVaultSkillActions.Use,
        subject: ProjectPermissionSub.AgentVaultSkills,
        conditions: { skillId: { $eq: SKILL } }
      }
    ]);
    expect(canUseAgentVaultService(permission, { id: SERVICE, accessBundles: [] })).toBe(true);
    expect(canUseAgentVaultSkill(permission, { id: SKILL, accessBundles: [] })).toBe(true);
    expect(canUseAgentVaultSkill(permission, { id: SERVICE, accessBundles: [] })).toBe(false);
    expect(canUseAgentVaultAccessBundles(permission)).toBe(false);
    expect(canUseAgentVaultSkills(permission)).toBe(true);
  });

  it("refuses a bundle a role denies, even beside an allow for every bundle", () => {
    const permission = abilityOf([
      {
        action: ProjectPermissionAgentVaultAccessBundleActions.Use,
        subject: ProjectPermissionSub.AgentVaultAccessBundles
      },
      {
        action: ProjectPermissionAgentVaultAccessBundleActions.Use,
        subject: ProjectPermissionSub.AgentVaultAccessBundles,
        conditions: { accessBundleId: { $in: [OTHER_BUNDLE] } },
        inverted: true
      }
    ]);
    expect(canUseAgentVaultAccessBundle(permission, BUNDLE)).toBe(true);
    expect(canUseAgentVaultAccessBundle(permission, OTHER_BUNDLE)).toBe(false);
    expect(
      canUseAgentVaultService(permission, { id: SERVICE, accessBundles: [{ id: OTHER_BUNDLE }] })
    ).toBe(false);
  });

  it("gives everything in a usable bundle, even a service or skill a role denies on its own", () => {
    const permission = abilityOf([
      useBundle(BUNDLE),
      {
        action: ProjectPermissionAgentVaultServiceActions.Use,
        subject: ProjectPermissionSub.AgentVaultServices,
        conditions: { serviceId: { $in: [SERVICE] } },
        inverted: true
      },
      {
        action: ProjectPermissionAgentVaultSkillActions.Use,
        subject: ProjectPermissionSub.AgentVaultSkills,
        inverted: true
      }
    ]);
    expect(
      canUseAgentVaultService(permission, { id: SERVICE, accessBundles: [{ id: BUNDLE }] })
    ).toBe(true);
    expect(canUseAgentVaultSkill(permission, { id: SKILL, accessBundles: [{ id: BUNDLE }] })).toBe(
      true
    );
    expect(canUseAgentVaultService(permission, { id: SERVICE, accessBundles: [] })).toBe(false);
  });
});

describe("adding to a bundle", () => {
  it("needs Use on the item from the caller's own roles, not through a bundle", () => {
    const throughBundle = abilityOf([useBundle(BUNDLE)]);
    expect(canAddServiceToAgentVaultBundle(throughBundle, SERVICE)).toBe(false);
    expect(canAddSkillToAgentVaultBundle(throughBundle, SKILL)).toBe(false);

    const direct = abilityOf([
      {
        action: ProjectPermissionAgentVaultServiceActions.Use,
        subject: ProjectPermissionSub.AgentVaultServices,
        conditions: { serviceId: { $in: [SERVICE] } }
      },
      {
        action: ProjectPermissionAgentVaultSkillActions.Use,
        subject: ProjectPermissionSub.AgentVaultSkills
      }
    ]);
    expect(canAddServiceToAgentVaultBundle(direct, SERVICE)).toBe(true);
    expect(canAddServiceToAgentVaultBundle(direct, OTHER_SERVICE)).toBe(false);
    expect(canAddSkillToAgentVaultBundle(direct, SKILL)).toBe(true);
  });
});

describe("canUseNewAgentVaultSkill", () => {
  const useSkills = (conditions?: Record<string, unknown>, inverted = false): TRule => ({
    action: ProjectPermissionAgentVaultSkillActions.Use,
    subject: ProjectPermissionSub.AgentVaultSkills,
    ...(conditions ? { conditions } : {}),
    ...(inverted ? { inverted } : {})
  });

  it("is true only when the caller's roles let them use every new skill", () => {
    expect(canUseNewAgentVaultSkill(abilityOf([useSkills()]))).toBe(true);
    expect(
      canUseNewAgentVaultSkill(
        abilityOf([useSkills(), useSkills({ skillId: { $in: [SKILL] } }, true)])
      )
    ).toBe(true);
    expect(canUseNewAgentVaultSkill(abilityOf([useSkills({ skillId: { $in: [SKILL] } })]))).toBe(
      false
    );
    expect(canUseNewAgentVaultSkill(abilityOf([useSkills(), useSkills(undefined, true)]))).toBe(
      false
    );
  });

  it("doesn't need crypto.randomUUID, which a dashboard served over plain HTTP lacks", () => {
    const randomUUID = vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => {
      throw new TypeError("crypto.randomUUID is not a function");
    });
    try {
      expect(canUseNewAgentVaultSkill(abilityOf([useSkills()]))).toBe(true);
    } finally {
      randomUUID.mockRestore();
    }
  });

  it("isn't fooled by a deny on the all-zero id, which a rule may name like any other", () => {
    const zeroId = "00000000-0000-0000-0000-000000000000";
    expect(
      canUseNewAgentVaultSkill(
        abilityOf([useSkills(), useSkills({ skillId: { $eq: zeroId } }, true)])
      )
    ).toBe(true);
  });
});

describe("canReadEveryAgentVaultMember", () => {
  const readUsersAndGroups: TRule[] = [
    { action: ProjectPermissionMemberActions.Read, subject: ProjectPermissionSub.Member },
    { action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.Groups }
  ];
  const readIdentities = (conditions?: Record<string, unknown>, inverted = false): TRule => ({
    action: ProjectPermissionIdentityActions.Read,
    subject: ProjectPermissionSub.Identity,
    ...(conditions ? { conditions } : {}),
    ...(inverted ? { inverted } : {})
  });

  it("is true only when identity read covers every machine identity", () => {
    expect(canReadEveryAgentVaultMember(abilityOf([...readUsersAndGroups, readIdentities()]))).toBe(
      true
    );
    expect(
      canReadEveryAgentVaultMember(
        abilityOf([...readUsersAndGroups, readIdentities({ identityId: { $eq: OTHER_SERVICE } })])
      )
    ).toBe(false);
    expect(
      canReadEveryAgentVaultMember(
        abilityOf([
          ...readUsersAndGroups,
          readIdentities(),
          readIdentities({ identityId: { $eq: OTHER_SERVICE } }, true)
        ])
      )
    ).toBe(false);
    expect(canReadEveryAgentVaultMember(abilityOf([readIdentities()]))).toBe(false);
  });
});

describe("canUseNewAgentVaultService", () => {
  const useServices = (conditions?: Record<string, unknown>, inverted = false): TRule => ({
    action: ProjectPermissionAgentVaultServiceActions.Use,
    subject: ProjectPermissionSub.AgentVaultServices,
    ...(conditions ? { conditions } : {}),
    ...(inverted ? { inverted } : {})
  });

  it("is true only when the caller's roles let them use every new service", () => {
    expect(canUseNewAgentVaultService(abilityOf([useServices()]))).toBe(true);
    expect(
      canUseNewAgentVaultService(abilityOf([useServices({ serviceId: { $in: [SERVICE] } })]))
    ).toBe(false);
    expect(
      canUseNewAgentVaultService(abilityOf([useServices(), useServices(undefined, true)]))
    ).toBe(false);
    expect(
      canUseNewAgentVaultService(
        abilityOf([useServices(), useServices({ serviceId: { $eq: OTHER_SERVICE } }, true)])
      )
    ).toBe(true);
  });
});

describe("canPickAgentVaultService and canPickAgentVaultSkill", () => {
  const useTheBundle: TRule = {
    action: ProjectPermissionAgentVaultAccessBundleActions.Use,
    subject: ProjectPermissionSub.AgentVaultAccessBundles,
    conditions: { accessBundleId: { $eq: BUNDLE } }
  };
  const service = { id: SERVICE, accessBundles: [{ id: BUNDLE }] };
  const skill = { id: SKILL, accessBundles: [{ id: BUNDLE }] };

  it("leaves out an item a role denies, though the bundle still gives it", () => {
    const permission = abilityOf([
      useTheBundle,
      {
        action: ProjectPermissionAgentVaultServiceActions.Use,
        subject: ProjectPermissionSub.AgentVaultServices,
        conditions: { serviceId: { $eq: SERVICE } },
        inverted: true
      },
      {
        action: ProjectPermissionAgentVaultSkillActions.Use,
        subject: ProjectPermissionSub.AgentVaultSkills,
        conditions: { skillId: { $eq: SKILL } },
        inverted: true
      }
    ]);
    expect(canUseAgentVaultService(permission, service as never)).toBe(true);
    expect(canPickAgentVaultService(permission, service as never)).toBe(false);
    expect(canUseAgentVaultSkill(permission, skill as never)).toBe(true);
    expect(canPickAgentVaultSkill(permission, skill as never)).toBe(false);
  });

  it("offers an item the bundle gives when nothing denies it", () => {
    const permission = abilityOf([useTheBundle]);
    expect(canPickAgentVaultService(permission, service as never)).toBe(true);
    expect(canPickAgentVaultSkill(permission, skill as never)).toBe(true);
  });
});

describe("agentVaultStartSessionDeniedReason", () => {
  const CALLER = "2b7d4e91-5c3a-4f08-b6d2-8e1a9c4f7b30";
  const startSessions: TRule = {
    action: ProjectPermissionAgentVaultSessionActions.Create,
    subject: ProjectPermissionSub.AgentVaultSessions
  };
  const readSessions = (actorId: Record<string, string>): TRule => ({
    action: ProjectPermissionAgentVaultSessionActions.Read,
    subject: ProjectPermissionSub.AgentVaultSessions,
    conditions: { actorId }
  });

  it("allows a role that can start sessions and view the caller's own", () => {
    expect(
      agentVaultStartSessionDeniedReason(
        abilityOf([startSessions, readSessions({ $eq: CALLER })]),
        CALLER
      )
    ).toBeUndefined();
  });

  it("names Start for a role that can view sessions but not start them", () => {
    expect(
      agentVaultStartSessionDeniedReason(abilityOf([readSessions({ $eq: CALLER })]), CALLER)
    ).toContain("add Start");
  });

  it("names View Own for a role that can start sessions and view only other people's", () => {
    expect(
      agentVaultStartSessionDeniedReason(
        abilityOf([startSessions, readSessions({ $ne: CALLER })]),
        CALLER
      )
    ).toContain("add View Own");
  });
});

describe("agentVaultSessionListScope", () => {
  it("keeps the caller's choice only while they can read both their own and other people's sessions", () => {
    const both = { canReadOwn: true, canReadOthers: true };
    expect(agentVaultSessionListScope(AgentVaultSessionScope.Mine, both)).toBe(
      AgentVaultSessionScope.Mine
    );
    expect(agentVaultSessionListScope(AgentVaultSessionScope.All, both)).toBe(
      AgentVaultSessionScope.All
    );
  });

  it("lists everyone's for a role that reads only other people's sessions, whatever was saved", () => {
    expect(
      agentVaultSessionListScope(AgentVaultSessionScope.Mine, {
        canReadOwn: false,
        canReadOthers: true
      })
    ).toBe(AgentVaultSessionScope.All);
  });

  it("lists the caller's own for a role that reads only those", () => {
    expect(
      agentVaultSessionListScope(AgentVaultSessionScope.All, {
        canReadOwn: true,
        canReadOthers: false
      })
    ).toBe(AgentVaultSessionScope.Mine);
  });
});

describe("canListAgentVaultSkills", () => {
  it("answers for a role that can use a bundle, whose skills the list holds, as well as one that reads skills", () => {
    expect(canListAgentVaultSkills(abilityOf([useBundle(BUNDLE)]))).toBe(true);
    expect(
      canListAgentVaultSkills(
        abilityOf([
          {
            action: ProjectPermissionAgentVaultSkillActions.Read,
            subject: ProjectPermissionSub.AgentVaultSkills
          }
        ])
      )
    ).toBe(true);
    expect(canListAgentVaultSkills(abilityOf(readEverything.slice(0, 2)))).toBe(false);
  });
});
