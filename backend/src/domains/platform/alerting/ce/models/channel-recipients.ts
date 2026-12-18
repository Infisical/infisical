import { RuleViolationError } from "@app/domains/lib/errors";

import { AlertPrincipalType, PROJECT_WIDE_PRINCIPAL_TYPES } from "./enums";

export type TChannelRecipientRecord = { principalType: AlertPrincipalType; principalId: string };

const PROJECT_WIDE_LABELS: Record<string, string> = {
  [AlertPrincipalType.ProjectMembers]: "All project members",
  [AlertPrincipalType.ProjectAdmins]: "Project admins",
  [AlertPrincipalType.Approvers]: "All approvers"
};

const projectWideLabel = (recipient: TChannelRecipientRecord) => PROJECT_WIDE_LABELS[recipient.principalType];

type TRecipientTypeRules = { allowEmailAddresses: boolean; allowProjectAdmins?: boolean; allowApprovers?: boolean };

// Who a directed channel addresses: users, groups, email addresses, or a project's members, admins or approvers
// (resolved at send time). Validation that needs other domains (membership, verified email domains) is the recipient
// service's.
export class ChannelRecipients {
  private constructor(private readonly recipients: readonly TChannelRecipientRecord[]) {}

  // Checks run in this order, as the alert API always has: allowed types, duplicates, project-wide principals.
  static create(
    recipients: TChannelRecipientRecord[],
    rules: TRecipientTypeRules & { projectId: string | null }
  ): ChannelRecipients {
    ChannelRecipients.assertTypesAllowed(recipients, rules);

    const seen = new Set<string>();
    const duplicates = new Set<string>();
    recipients.forEach((recipient) => {
      const key = ChannelRecipients.keyOf(recipient);
      if (seen.has(key)) duplicates.add(recipient.principalId);
      seen.add(key);
    });
    if (duplicates.size) {
      throw new RuleViolationError({ message: `Duplicate recipients: ${[...duplicates].join(", ")}` });
    }

    const projectWide = recipients.filter((r) => PROJECT_WIDE_PRINCIPAL_TYPES.includes(r.principalType));
    if (projectWide.length) {
      if (!rules.projectId) {
        throw new RuleViolationError({
          message: `${projectWideLabel(projectWide[0])} can only be notified by a project alert`
        });
      }
      const foreign = projectWide.find((r) => r.principalId !== rules.projectId);
      if (foreign) {
        throw new RuleViolationError({ message: `${projectWideLabel(foreign)} must refer to the alert's own project` });
      }
    }
    return ChannelRecipients.restore(recipients);
  }

  // The first of create()'s checks alone. A channel test on an alert type without email recipients runs only this one.
  static assertTypesAllowed(recipients: TChannelRecipientRecord[], rules: TRecipientTypeRules): void {
    if (!rules.allowEmailAddresses && recipients.some((r) => r.principalType === AlertPrincipalType.Email)) {
      throw new RuleViolationError({ message: "This alert type doesn't accept email address recipients" });
    }
    if (!rules.allowProjectAdmins && recipients.some((r) => r.principalType === AlertPrincipalType.ProjectAdmins)) {
      throw new RuleViolationError({ message: "This alert type doesn't accept project admins as recipients" });
    }
    if (!rules.allowApprovers && recipients.some((r) => r.principalType === AlertPrincipalType.Approvers)) {
      throw new RuleViolationError({ message: "This alert type doesn't accept approvers as recipients" });
    }
  }

  static keyOf(recipient: TChannelRecipientRecord): string {
    const principalId =
      recipient.principalType === AlertPrincipalType.Email
        ? recipient.principalId.toLowerCase()
        : recipient.principalId;
    return `${recipient.principalType}:${principalId}`;
  }

  static restore(recipients: TChannelRecipientRecord[]): ChannelRecipients {
    return new ChannelRecipients(recipients.map((recipient) => ({ ...recipient })));
  }

  static none(): ChannelRecipients {
    return new ChannelRecipients([]);
  }

  get size(): number {
    return this.recipients.length;
  }

  // Distinct principal ids of one type.
  idsOf(principalType: AlertPrincipalType): string[] {
    return [...new Set(this.recipients.filter((r) => r.principalType === principalType).map((r) => r.principalId))];
  }

  toJSON(): TChannelRecipientRecord[] {
    return this.recipients.map((recipient) => ({ ...recipient }));
  }
}
