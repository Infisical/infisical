import { ScimEvent, ScimEventType } from "./scim-event";

describe("ScimEvent", () => {
  test("should store the event types scim_events rows already hold", () => {
    // Action
    const types = { ...ScimEventType };

    // Assert
    expect(types).toEqual({
      LIST_USERS: "list-users",
      GET_USER: "get-user",
      CREATE_USER: "create-user",
      UPDATE_USER: "update-user",
      REPLACE_USER: "replace-user",
      DELETE_USER: "delete-user",
      LIST_GROUPS: "list-groups",
      GET_GROUP: "get-group",
      CREATE_GROUP: "create-group",
      UPDATE_GROUP: "update-group",
      REPLACE_GROUP: "replace-group",
      DELETE_GROUP: "delete-group"
    });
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
