import { describe, expect, test } from "vitest";

import {
  countTemplateV2Changes,
  templateV2RoleProblem,
  templateV2RoleSlugLock,
  templateV2RoleUsage,
  TProjectTemplateV2Draft
} from "@app/helpers/projectTemplateV2";
import { ProjectType } from "@app/hooks/api/projects/types";

const ROLE = {
  key: "role-key",
  id: "role-item",
  name: "Deployer",
  slug: "deployer",
  permissions: []
};

const draftWith = (userRoles: string[][], missing: boolean[] = []): TProjectTemplateV2Draft => ({
  name: "backend-service",
  description: "",
  environments: { strict: false, items: [] },
  roles: { strict: false, items: [ROLE] },
  users: {
    strict: false,
    items: userRoles.map((roles, index) => ({
      key: `user-${index}`,
      id: `user-item-${index}`,
      username: `user${index}@example.com`,
      roles,
      missing: missing[index] ?? false
    }))
  },
  groups: { strict: false, items: [] },
  identities: { strict: false, items: [] }
});

describe("templateV2RoleSlugLock", () => {
  test("locks the slug while the draft assigns the role", () => {
    const draft = draftWith([["deployer"]]);

    expect(templateV2RoleSlugLock(draft, draft, ROLE)).toEqual({
      usage: ["1 user"],
      isInSavedTemplate: false
    });
  });

  test("keeps the slug locked after the draft takes the role off, until that is saved", () => {
    const saved = draftWith([["deployer"]]);
    const draft = draftWith([["viewer"]]);

    expect(templateV2RoleSlugLock(draft, saved, ROLE)).toEqual({
      usage: ["1 user"],
      isInSavedTemplate: true
    });
    expect(
      templateV2RoleProblem(
        ProjectType.SecretManager,
        draft,
        { key: ROLE.key, name: ROLE.name, slug: "releaser" },
        saved
      )
    ).toEqual({
      field: "slug",
      message:
        'Can\'t change the slug of "Deployer" yet: the saved template still assigns it to 1 user. Save the removals first.'
    });
  });

  test("frees the slug once neither the draft nor the saved template assigns the role", () => {
    const draft = draftWith([["viewer"]]);

    expect(templateV2RoleSlugLock(draft, draft, ROLE)).toBeUndefined();
  });

  test("leaves a role the saved template doesn't have yet unlocked", () => {
    const saved = draftWith([["deployer"]]);
    const draft = draftWith([]);

    expect(templateV2RoleSlugLock(draft, saved, { slug: "deployer" })).toBeUndefined();
  });
});

describe("members that left the organization", () => {
  test("count as pending changes, since saving drops them", () => {
    const saved = draftWith([["deployer"]], [true]);

    expect(countTemplateV2Changes(saved, saved)).toBe(1);
  });

  test("don't hold a role in the draft", () => {
    const draft = draftWith([["deployer"]], [true]);

    expect(templateV2RoleUsage(draft, "deployer")).toEqual([]);
  });

  test("still lock a role's slug while the saved template holds them", () => {
    const saved = draftWith([["deployer"]], [true]);

    expect(templateV2RoleSlugLock(saved, saved, ROLE)).toEqual({
      usage: ["1 user"],
      isInSavedTemplate: true
    });
  });
});
