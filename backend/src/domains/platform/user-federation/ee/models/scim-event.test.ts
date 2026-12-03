import { ScimEvent as LegacyScimEvent } from "@app/ee/services/scim/scim-types";

import { ScimEvent, ScimEventType } from "./scim-event";

describe("ScimEvent", () => {
  test("should store the event types legacy SCIM stores", () => {
    // Action
    const types = { ...ScimEventType };

    // Assert
    expect(types).toEqual({ ...LegacyScimEvent });
  });

  test("should record what the identity provider did", () => {
    // Setup
    const now = new Date("2026-01-01T00:00:00Z");

    // Action
    const event = ScimEvent.create(
      { orgId: "org-1", eventType: ScimEventType.CREATE_USER, event: { email: "a@example.com" } },
      now
    );

    // Assert
    expect(event.toJSON()).toMatchObject({
      orgId: "org-1",
      eventType: "create-user",
      event: { email: "a@example.com" },
      createdAt: now
    });
  });
});
