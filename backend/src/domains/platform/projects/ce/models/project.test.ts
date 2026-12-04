import { randomUUID } from "node:crypto";

import { ProjectType } from "@app/db/schemas";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

import { Project } from "./project";

const project = (type = ProjectType.SecretManager) =>
  Project.restore({ id: randomUUID(), name: "payments", slug: "payments", orgId: "org-a", type });

describe("Project.assertUsableBy", () => {
  test("should refuse a project of another org with the legacy message", () => {
    // Setup
    const payments = project();

    // Action
    const result = () => payments.assertUsableBy({ orgId: "org-b" });

    // Assert
    expect(result).toThrow(PermissionDeniedError);
    expect(result).toThrow("This project does not belong to your selected organization.");
  });

  test("should refuse a check for another product's project type with the legacy message", () => {
    // Setup
    const payments = project(ProjectType.SecretManager);

    // Action
    const result = () => payments.assertUsableBy({ orgId: "org-a", type: ProjectType.PAM });

    // Assert
    expect(result).toThrow(RuleViolationError);
    expect(result).toThrow(
      `The project is of type ${ProjectType.SecretManager}. Operations of type ${ProjectType.PAM} are not allowed.`
    );
  });

  test("should refuse another org before checking the type", () => {
    // Setup
    const payments = project(ProjectType.SecretManager);

    // Action
    const result = () => payments.assertUsableBy({ orgId: "org-b", type: ProjectType.PAM });

    // Assert
    expect(result).toThrow(PermissionDeniedError);
  });

  test("should allow its own org, with its own type or none", () => {
    // Setup
    const payments = project(ProjectType.KMS);

    // Action
    const result = () => {
      payments.assertUsableBy({ orgId: "org-a" });
      payments.assertUsableBy({ orgId: "org-a", type: ProjectType.KMS });
    };

    // Assert
    expect(result).not.toThrow();
  });
});

describe("Project.auditLogsRetentionDays", () => {
  test("should read null when the project keeps its plan's retention", () => {
    // Action
    const retention = project().auditLogsRetentionDays;

    // Assert
    expect(retention).toBeNull();
  });

  test("should read the project's own retention", () => {
    // Setup
    const payments = Project.restore({
      id: randomUUID(),
      name: "payments",
      slug: "payments",
      orgId: "org-a",
      type: ProjectType.SecretManager,
      auditLogsRetentionDays: 7
    });

    // Action
    const retention = payments.auditLogsRetentionDays;

    // Assert
    expect(retention).toBe(7);
  });
});

describe("Project.create", () => {
  test("should keep a chosen slug as given", () => {
    // Action
    const created = Project.create({
      orgId: "org-1",
      name: "Payments",
      slug: "payments",
      type: ProjectType.SecretManager
    });

    // Assert
    expect(created.slug).toBe("payments");
    expect(created.hasChosenSlug).toBe(true);
  });

  test("should give two projects with the same name and no chosen slug different slugs", () => {
    // Action
    const first = Project.create({ orgId: "org-1", name: "Payments API", type: ProjectType.SecretManager });
    const second = Project.create({ orgId: "org-1", name: "Payments API", type: ProjectType.SecretManager });

    // Assert
    expect(first.slug).toMatch(/^payments-api-/);
    expect(first.slug).not.toBe(second.slug);
    expect(first.hasChosenSlug).toBe(false);
  });
});

describe("Project.assertSlugFree", () => {
  const now = new Date("2026-11-29T12:00:00Z");

  test("should allow a slug no project holds, or one a live project holds (the insert refuses that)", () => {
    // Assert
    expect(() => Project.assertSlugFree("payments", null, now)).not.toThrow();
    expect(() => Project.assertSlugFree("payments", { deleteAfter: null }, now)).not.toThrow();
  });

  test("should refuse a slug held by a project still in its grace period", () => {
    // Action
    const assert = () => Project.assertSlugFree("payments", { deleteAfter: new Date(now.getTime() + 60_000) }, now);

    // Assert
    expect(assert).toThrow(
      "Project slug 'payments' is held by a pending-deletion project. Permanently delete that project first, then retry."
    );
  });

  test("should refuse a slug held by a project the cleanup worker is removing", () => {
    // Action
    const assert = () => Project.assertSlugFree("payments", { deleteAfter: new Date(now.getTime() - 60_000) }, now);

    // Assert
    expect(assert).toThrow(
      "Project slug 'payments' is held by a project that is being permanently deleted. Try again in a few minutes."
    );
  });
});
