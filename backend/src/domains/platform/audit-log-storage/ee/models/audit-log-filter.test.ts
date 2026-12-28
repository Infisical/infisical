import { RuleViolationError } from "@app/domains/lib/errors";
import { AuditLogEventClass, EventType } from "@app/domains/platform/audit-log-core/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { AuditLogFilter } from "./audit-log-filter";

const base = { orgId: "org-1", startDate: "2026-12-01T00:00:00.000Z", endDate: "2026-12-02T00:00:00.000Z" };

describe("AuditLogFilter.create", () => {
  test("should refuse an actor id for an actor type that records none", () => {
    // Action
    const create = () => AuditLogFilter.create({ ...base, actorType: ActorType.PLATFORM, actorId: "x" });

    // Assert
    expect(create).toThrow(
      new RuleViolationError({ message: "Actor type 'platform' does not support filtering by actor ID" })
    );
  });

  test("should match an actor id under the user's key when no actor type is given", () => {
    // Action
    const filter = AuditLogFilter.create({ ...base, actorId: "u1" });

    // Assert
    expect(filter.actorMetadataMatch).toEqual({ key: "userId", value: "u1" });
  });

  test("should match nothing when the event classes cover none of the event types", () => {
    // Action
    const filter = AuditLogFilter.create({
      ...base,
      eventClasses: [AuditLogEventClass.Authorization],
      eventTypes: [EventType.GET_SECRETS]
    });

    // Assert
    expect(filter.matchesNothing).toBe(true);
  });

  test("should apply the secret filters only to a project's secret events", () => {
    // Action
    const orgWide = AuditLogFilter.create({ ...base, environment: "dev" });
    const nonSecretEvents = AuditLogFilter.create({
      ...base,
      projectId: "p1",
      environment: "dev",
      eventTypes: [EventType.USER_LOGIN]
    });
    const secretEvents = AuditLogFilter.create({
      ...base,
      projectId: "p1",
      environment: "dev",
      secretKey: "KEY",
      eventTypes: [EventType.GET_SECRET]
    });

    // Assert
    expect(orgWide.secretFilters).toBeUndefined();
    expect(nonSecretEvents.secretFilters).toBeUndefined();
    expect(secretEvents.secretFilters).toEqual({ environment: "dev", secretKey: "KEY" });
  });
});
