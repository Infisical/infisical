import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";

import { ChannelRecipients, TChannelRecipientRecord } from "./channel-recipients";
import { AlertPrincipalType } from "./enums";

const projectId = randomUUID();

const rules = { projectId, allowEmailAddresses: true, allowProjectAdmins: true, allowApprovers: true };

const recipient = (principalType: AlertPrincipalType, principalId: string = randomUUID()): TChannelRecipientRecord => ({
  principalType,
  principalId
});

describe("ChannelRecipients.create", () => {
  test("should keep every kind of recipient the rules allow", () => {
    // Setup
    const recipients = [
      recipient(AlertPrincipalType.User),
      recipient(AlertPrincipalType.Group),
      recipient(AlertPrincipalType.Email, "ops@example.com"),
      recipient(AlertPrincipalType.ProjectMembers, projectId),
      recipient(AlertPrincipalType.ProjectAdmins, projectId),
      recipient(AlertPrincipalType.Approvers, projectId)
    ];

    // Action
    const created = ChannelRecipients.create(recipients, rules);

    // Assert
    expect(created.toJSON()).toEqual(recipients);
    expect(created.size).toBe(6);
  });

  test("should refuse email addresses when the rules do not allow them", () => {
    // Setup
    const recipients = [recipient(AlertPrincipalType.Email, "ops@example.com")];

    // Action
    const result = () => ChannelRecipients.create(recipients, { ...rules, allowEmailAddresses: false });

    // Assert
    expect(result).toThrow(
      new RuleViolationError({ message: "This alert type doesn't accept email address recipients" })
    );
  });

  test("should refuse project admins unless the rules allow them", () => {
    // Setup
    const recipients = [recipient(AlertPrincipalType.ProjectAdmins, projectId)];

    // Action
    const result = () => ChannelRecipients.create(recipients, { projectId, allowEmailAddresses: true });

    // Assert
    expect(result).toThrow(
      new RuleViolationError({ message: "This alert type doesn't accept project admins as recipients" })
    );
  });

  test("should refuse approvers unless the rules allow them", () => {
    // Setup
    const recipients = [recipient(AlertPrincipalType.Approvers, projectId)];

    // Action
    const result = () => ChannelRecipients.create(recipients, { ...rules, allowApprovers: false });

    // Assert
    expect(result).toThrow(
      new RuleViolationError({ message: "This alert type doesn't accept approvers as recipients" })
    );
  });

  test("should check the allowed types before duplicates", () => {
    // Setup
    const email = recipient(AlertPrincipalType.Email, "ops@example.com");

    // Action
    const result = () => ChannelRecipients.create([email, email], { ...rules, allowEmailAddresses: false });

    // Assert
    expect(result).toThrow("This alert type doesn't accept email address recipients");
  });

  test("should refuse duplicates, naming each once", () => {
    // Setup
    const user = recipient(AlertPrincipalType.User);
    const group = recipient(AlertPrincipalType.Group);

    // Action
    const result = () => ChannelRecipients.create([user, group, user, user, group], rules);

    // Assert
    expect(result).toThrow(
      new RuleViolationError({ message: `Duplicate recipients: ${user.principalId}, ${group.principalId}` })
    );
  });

  test("should treat email addresses that differ only in case as duplicates", () => {
    // Setup
    const recipients = [
      recipient(AlertPrincipalType.Email, "Ops@Example.com"),
      recipient(AlertPrincipalType.Email, "ops@example.com")
    ];

    // Action
    const result = () => ChannelRecipients.create(recipients, rules);

    // Assert
    expect(result).toThrow(new RuleViolationError({ message: "Duplicate recipients: ops@example.com" }));
  });

  test("should allow the same id as different principal types", () => {
    // Setup
    const id = randomUUID();

    // Action
    const created = ChannelRecipients.create(
      [recipient(AlertPrincipalType.User, id), recipient(AlertPrincipalType.Group, id)],
      rules
    );

    // Assert
    expect(created.size).toBe(2);
  });

  test("should check duplicates before project-wide recipients", () => {
    // Setup
    const members = recipient(AlertPrincipalType.ProjectMembers, randomUUID());

    // Action
    const result = () => ChannelRecipients.create([members, members], rules);

    // Assert
    expect(result).toThrow(`Duplicate recipients: ${members.principalId}`);
  });

  test.each([
    [AlertPrincipalType.ProjectMembers, "All project members"],
    [AlertPrincipalType.ProjectAdmins, "Project admins"],
    [AlertPrincipalType.Approvers, "All approvers"]
  ])("should refuse %s on an alert with no project", (principalType, label) => {
    // Setup
    const recipients = [recipient(principalType, projectId)];

    // Action
    const result = () => ChannelRecipients.create(recipients, { ...rules, projectId: null });

    // Assert
    expect(result).toThrow(new RuleViolationError({ message: `${label} can only be notified by a project alert` }));
  });

  test.each([
    [AlertPrincipalType.ProjectMembers, "All project members"],
    [AlertPrincipalType.ProjectAdmins, "Project admins"],
    [AlertPrincipalType.Approvers, "All approvers"]
  ])("should refuse %s of another project", (principalType, label) => {
    // Setup
    const recipients = [recipient(principalType, projectId), recipient(principalType, randomUUID())];

    // Action
    const result = () => ChannelRecipients.create(recipients, rules);

    // Assert
    expect(result).toThrow(new RuleViolationError({ message: `${label} must refer to the alert's own project` }));
  });
});

describe("ChannelRecipients.idsOf", () => {
  test("should list the distinct ids of one principal type", () => {
    // Setup
    const userId = randomUUID();
    const recipients = ChannelRecipients.restore([
      recipient(AlertPrincipalType.User, userId),
      recipient(AlertPrincipalType.Group),
      recipient(AlertPrincipalType.User, userId)
    ]);

    // Action
    const ids = recipients.idsOf(AlertPrincipalType.User);

    // Assert
    expect(ids).toEqual([userId]);
    expect(recipients.idsOf(AlertPrincipalType.Email)).toEqual([]);
  });
});

describe("ChannelRecipients.restore", () => {
  test("should not share rows with the records it was given or returns", () => {
    // Setup
    const records = [recipient(AlertPrincipalType.User)];
    const recipients = ChannelRecipients.restore(records);

    // Action
    records[0].principalId = "changed";
    recipients.toJSON()[0].principalId = "changed";

    // Assert
    expect(recipients.toJSON()[0].principalId).not.toBe("changed");
  });

  test("should hold no recipients when none", () => {
    // Setup
    const recipients = ChannelRecipients.none();

    // Action
    const { size } = recipients;

    // Assert
    expect(size).toBe(0);
    expect(recipients.toJSON()).toEqual([]);
  });
});
