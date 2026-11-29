import { ProjectType } from "@app/db/schemas";

import { NewProject } from "./new-project";
import { ProjectDeletion } from "./project-deletion";

describe("NewProject.create", () => {
  test("should keep a chosen slug as given", () => {
    // Action
    const project = NewProject.create({
      orgId: "org-1",
      name: "Payments",
      slug: "payments",
      type: ProjectType.SecretManager
    });

    // Assert
    expect(project.slug).toBe("payments");
    expect(project.hasChosenSlug).toBe(true);
  });

  test("should give two projects with the same name and no chosen slug different slugs", () => {
    // Action
    const first = NewProject.create({ orgId: "org-1", name: "Payments API", type: ProjectType.SecretManager });
    const second = NewProject.create({ orgId: "org-1", name: "Payments API", type: ProjectType.SecretManager });

    // Assert
    expect(first.slug).toMatch(/^payments-api-/);
    expect(first.slug).not.toBe(second.slug);
    expect(first.hasChosenSlug).toBe(false);
  });
});

describe("ProjectDeletion.assertSlugFree", () => {
  const now = new Date("2026-11-29T12:00:00Z");

  test("should allow a slug no project holds, or one a live project holds (the insert refuses that)", () => {
    // Assert
    expect(() => ProjectDeletion.assertSlugFree("payments", null, now)).not.toThrow();
    expect(() => ProjectDeletion.assertSlugFree("payments", { deleteAfter: null }, now)).not.toThrow();
  });

  test("should refuse a slug held by a project still in its grace period", () => {
    // Action
    const assert = () =>
      ProjectDeletion.assertSlugFree("payments", { deleteAfter: new Date(now.getTime() + 60_000) }, now);

    // Assert
    expect(assert).toThrow(
      "Project slug 'payments' is held by a pending-deletion project. Permanently delete that project first, then retry."
    );
  });

  test("should refuse a slug held by a project the cleanup worker is removing", () => {
    // Action
    const assert = () =>
      ProjectDeletion.assertSlugFree("payments", { deleteAfter: new Date(now.getTime() - 60_000) }, now);

    // Assert
    expect(assert).toThrow(
      "Project slug 'payments' is held by a project that is being permanently deleted. Try again in a few minutes."
    );
  });
});
