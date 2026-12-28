import { describe, expect, test } from "vitest";

import { EventType } from "@app/domains/platform/audit-log-core/ce/module";

import { AuditLogExportFormat } from "../models/audit-log-export";
import { auditLogExportQuerySchema, exportAuditFiltersOf } from "./audit-log-schemas";

const projectId = "2f1d4c3e-0b6a-4e8f-9c1d-3a5b7c9d1e2f";

describe("auditLogExportQuerySchema", () => {
  test.each([
    ["an unknown format", { format: "xml" }],
    ["a start date past the retention range with no end date", { startDate: "2020-01-01T00:00:00.000Z" }],
    ["an environment without a project", { environment: "prod" }],
    ["a secret path without a project", { secretPath: "/app" }],
    ["a secret key without a project", { secretKey: "TOKEN" }],
    ["an actor with an invisible character", { actor: "user\u200bid" }],
    ["a blank project id", { projectId: "   " }],
    ["a metadata key with characters other than letters, digits and underscores", { eventMetadata: "bad-key=1" }],
    ["a secret key longer than a secret name can be", { projectId, secretKey: "K".repeat(501) }]
  ])("should refuse %s", (_, query) => {
    // Action
    const result = auditLogExportQuerySchema.safeParse(query);

    // Assert
    expect(result.success).toBe(false);
  });

  test("should accept a secret key as long as a secret name can be", () => {
    // Action
    const result = auditLogExportQuerySchema.safeParse({ projectId, secretKey: "K".repeat(500) });

    // Assert
    expect(result.success).toBe(true);
  });

  test("should default to JSON", () => {
    // Action
    const result = auditLogExportQuerySchema.parse({});

    // Assert
    expect(result.format).toBe(AuditLogExportFormat.Json);
  });
});

describe("exportAuditFiltersOf", () => {
  test("should record the filters asked for, without the project, dates, format or empty values, and the actor as actorId", () => {
    // Setup
    const query = auditLogExportQuerySchema.parse({
      projectId,
      startDate: new Date(Date.now() - 60_000).toISOString(),
      format: AuditLogExportFormat.Csv,
      eventType: EventType.CREATE_SECRET,
      secretKey: "TOKEN",
      actor: "user-1",
      eventMetadata: "dropped="
    });

    // Action
    const filters = exportAuditFiltersOf(query);

    // Assert
    expect(filters).toEqual({ eventType: [EventType.CREATE_SECRET], secretKey: "TOKEN", actorId: "user-1" });
  });
});
