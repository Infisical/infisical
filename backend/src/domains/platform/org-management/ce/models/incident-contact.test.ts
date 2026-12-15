import { RuleViolationError } from "@app/domains/lib/errors";

import { IncidentContact } from "./incident-contact";

describe("IncidentContact", () => {
  test("should trim the address it is created with", () => {
    // Action
    const contact = IncidentContact.create({ orgId: "org-1", email: "  security@acme.com " });

    // Assert
    expect(contact.toJSON()).toMatchObject({ orgId: "org-1", email: "security@acme.com" });
  });

  test("should refuse an address that is not an email", () => {
    // Action
    const create = () => IncidentContact.create({ orgId: "org-1", email: "not-an-email" });

    // Assert
    expect(create).toThrow(RuleViolationError);
  });

  test("should restore a stored contact as it was", () => {
    // Setup
    const record = IncidentContact.create({ orgId: "org-1", email: "security@acme.com" }).toJSON();

    // Action
    const restored = IncidentContact.restore(record);

    // Assert
    expect(restored.toJSON()).toEqual(record);
  });
});
