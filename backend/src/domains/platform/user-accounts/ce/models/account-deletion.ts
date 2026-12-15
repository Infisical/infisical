import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

export type TDeletionOrg = { id: string; name: string };

export type TAccountDeletionRecord = {
  canDelete: boolean;
  isOnlyServerAdmin: boolean;
  // Root orgs nobody else can sign in to. If nobody's left to sign in, nobody can cancel billing, so these orgs go with
  // the account.
  lastMemberOrganizations: TDeletionOrg[];
  // Orgs that keep other members but would lose their only admin.
  lastAdminOrganizations: TDeletionOrg[];
};

const formatOrgNames = (orgs: readonly { name: string }[]) => {
  const isSingleOrg = orgs.length === 1;
  return {
    isSingleOrg,
    orgNoun: isSingleOrg ? "the organization" : "the organizations",
    orgNames: orgs.map((org) => `'${org.name}'`).join(", ")
  };
};

// Whether a user may delete their own account, and which orgs go with it.
export class AccountDeletion {
  private constructor(
    private readonly isOnlyServerAdmin: boolean,
    private readonly lastMemberOrgs: readonly TDeletionOrg[],
    private readonly lastAdminOrgs: readonly TDeletionOrg[]
  ) {}

  static assess({
    isOnlyServerAdmin,
    lastMemberOrgs,
    lastAdminOrgs
  }: {
    isOnlyServerAdmin: boolean;
    lastMemberOrgs: TDeletionOrg[];
    lastAdminOrgs: (TDeletionOrg & { rootOrgId: string | null })[];
  }): AccountDeletion {
    // Orgs deleted with the account don't need another admin, and neither do their sub-orgs, which cascade.
    const deletedOrgIds = new Set(lastMemberOrgs.map((org) => org.id));
    const blockingAdminOrgs = lastAdminOrgs
      .filter((org) => !deletedOrgIds.has(org.id) && !(org.rootOrgId && deletedOrgIds.has(org.rootOrgId)))
      .map(({ id, name }) => ({ id, name }));
    return new AccountDeletion(
      isOnlyServerAdmin,
      Object.freeze(lastMemberOrgs.map(({ id, name }) => ({ id, name }))),
      Object.freeze(blockingAdminOrgs)
    );
  }

  // Refuses in this order: the only server admin, the only admin of an org that keeps other members, then a list of
  // last-member orgs the user did not confirm (only delete what the user actually saw). Returns the orgs to delete.
  assertDeletable(confirmedOrgIds: string[] | undefined): TDeletionOrg[] {
    // The super_admin table's `initialized` flag is not reset on user delete, so letting the last server admin delete
    // themselves leaves /admin/signup redirecting to /login, and the instance can't be recovered without the database.
    if (this.isOnlyServerAdmin) {
      throw new RuleViolationError({
        message:
          "Cannot delete the only server admin on this instance. Promote another user to server admin before deleting this account."
      });
    }

    if (this.lastAdminOrgs.length) {
      const { orgNoun, orgNames } = formatOrgNames(this.lastAdminOrgs);
      throw new RuleViolationError({
        message: `You are the only admin of ${orgNoun} ${orgNames}. Promote another member to admin before deleting your account.`
      });
    }

    const confirmed = new Set(confirmedOrgIds ?? []);
    const matchesConfirmed =
      this.lastMemberOrgs.length === confirmed.size && this.lastMemberOrgs.every((org) => confirmed.has(org.id));
    if (!matchesConfirmed) {
      const { isSingleOrg, orgNoun, orgNames } = formatOrgNames(this.lastMemberOrgs);
      if (!confirmedOrgIds) {
        throw new RuleViolationError({
          message: `You are the last member of ${orgNoun} ${orgNames}. Invite another member, or delete ${isSingleOrg ? "it" : "them"} along with your account.`
        });
      }
      if (!this.lastMemberOrgs.length) {
        throw new RuleViolationError({
          message:
            "You are no longer the last member of any organization. Review your account deletion and try again; nothing was deleted."
        });
      }
      throw new RuleViolationError({
        message: `The organizations you are the last member of have changed. You are now the last member of ${orgNoun} ${orgNames}. Review them and try again; nothing was deleted.`
      });
    }

    return this.lastMemberOrgs.map((org) => ({ ...org }));
  }

  // The current login was refused by an org the account would take with it (not a member, or its SSO policy).
  static loginCannotDeleteOrg(org: TDeletionOrg, reason: string): PermissionDeniedError {
    return new PermissionDeniedError({
      message: `Your current login cannot delete the organization '${org.name}': ${reason} Log in to that organization and delete it, or delete your account from there; nothing was deleted.`
    });
  }

  // Raised by the deletion under the org's locks, when someone joined after the user confirmed.
  static memberJoined(org: { name: string }): RuleViolationError {
    return new RuleViolationError({
      message: `Another member joined the organization '${org.name}' while your account was being deleted, so the organization and your account were kept. Review your account deletion and try again.`
    });
  }

  // Raised by the deletion under the org locks, when another admin left after the user was authorized.
  static becameLastAdmin(orgs: { name: string }[]): RuleViolationError {
    const { orgNoun, orgNames } = formatOrgNames(orgs);
    return new RuleViolationError({
      message: `You are now the only admin of ${orgNoun} ${orgNames}. Promote another member to admin before deleting your account.`
    });
  }

  toJSON(): TAccountDeletionRecord {
    return {
      canDelete: !this.isOnlyServerAdmin && !this.lastAdminOrgs.length,
      isOnlyServerAdmin: this.isOnlyServerAdmin,
      lastMemberOrganizations: this.lastMemberOrgs.map((org) => ({ ...org })),
      lastAdminOrganizations: this.lastAdminOrgs.map((org) => ({ ...org }))
    };
  }
}
