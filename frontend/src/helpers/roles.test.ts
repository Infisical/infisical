import { describe, expect, test } from "vitest";

import { ProjectType } from "@app/hooks/api/projects/types";

import { findProjectDefaultRole } from "./roles";

const customRoleId = "6f1d1c9e-2b4a-4c1e-9a57-3f0e8b2d7c11";
const roles = [
  { id: "shadow", slug: customRoleId },
  { id: "admin-id", slug: "admin" },
  { id: customRoleId, slug: "dev-readonly" }
];

describe("findProjectDefaultRole", () => {
  test("finds a custom default by id, not by a role whose slug equals that id", () => {
    const project = { type: ProjectType.SecretManager, defaultMembershipRole: customRoleId };
    expect(findProjectDefaultRole(roles, project)?.slug).toBe("dev-readonly");
  });

  test("finds a built-in default by slug", () => {
    const project = { type: ProjectType.SecretManager, defaultMembershipRole: "admin" };
    expect(findProjectDefaultRole(roles, project)?.id).toBe("admin-id");
  });

  test("returns nothing outside Secrets Management", () => {
    const project = { type: ProjectType.KMS, defaultMembershipRole: "admin" };
    expect(findProjectDefaultRole(roles, project)).toBeUndefined();
  });
});
