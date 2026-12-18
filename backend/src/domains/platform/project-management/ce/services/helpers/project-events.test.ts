import { ProjectDeletedEventV1 } from "./project-events";

describe("ProjectDeletedEventV1", () => {
  test("should accept a project id kept from before the Postgres migration", () => {
    // Setup
    const legacyId = "5f8e1c2b9a7d4e3f2a1b0c9d";

    // Action
    const parsed = ProjectDeletedEventV1.data.safeParse({
      projectId: legacyId,
      orgId: "8a6c0f8e-3b1a-4c2d-9e5f-1a2b3c4d5e6f",
      type: "secret-manager"
    });

    // Assert
    expect(parsed.success).toBe(true);
  });
});
