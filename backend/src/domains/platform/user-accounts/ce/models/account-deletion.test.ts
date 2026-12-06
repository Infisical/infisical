import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

import { AccountDeletion } from "./account-deletion";

const acme = { id: "org-1", name: "Acme" };
const beta = { id: "org-2", name: "Beta" };

const assess = ({
  isOnlyServerAdmin = false,
  lastMemberOrgs = [] as { id: string; name: string }[],
  lastAdminOrgs = [] as { id: string; name: string; rootOrgId: string | null }[]
} = {}) => AccountDeletion.assess({ isOnlyServerAdmin, lastMemberOrgs, lastAdminOrgs });

describe("AccountDeletion.assess", () => {
  test("should ignore admin orgs and sub-orgs deleted with the account", () => {
    // Setup
    const lastAdminOrgs = [
      { ...acme, rootOrgId: null },
      { id: "sub-1", name: "Acme Team", rootOrgId: acme.id }
    ];

    // Action
    const deletion = assess({ lastMemberOrgs: [acme], lastAdminOrgs });

    // Assert
    expect(deletion.toJSON()).toEqual({
      canDelete: true,
      isOnlyServerAdmin: false,
      lastMemberOrganizations: [acme],
      lastAdminOrganizations: []
    });
  });

  test("should report a sub-org the user is the only admin of, without its root", () => {
    // Action
    const deletion = assess({ lastAdminOrgs: [{ id: "sub-1", name: "Acme Team", rootOrgId: acme.id }] });

    // Assert
    expect(deletion.toJSON()).toMatchObject({
      canDelete: false,
      lastAdminOrganizations: [{ id: "sub-1", name: "Acme Team" }]
    });
  });

  test("should not allow deleting the only server admin", () => {
    // Action
    const deletion = assess({ isOnlyServerAdmin: true });

    // Assert
    expect(deletion.toJSON()).toMatchObject({ canDelete: false, isOnlyServerAdmin: true });
  });
});

describe("AccountDeletion.assertDeletable", () => {
  test("should return the confirmed orgs whatever order they were confirmed in", () => {
    // Setup
    const deletion = assess({ lastMemberOrgs: [acme, beta] });

    // Action
    const orgs = deletion.assertDeletable([beta.id, acme.id]);

    // Assert
    expect(orgs).toEqual([acme, beta]);
  });

  test("should allow an account that takes no org without confirmation", () => {
    // Action
    const orgs = assess().assertDeletable(undefined);

    // Assert
    expect(orgs).toEqual([]);
  });

  test("should refuse without confirmed orgs and name them", () => {
    // Setup
    const deletion = assess({ lastMemberOrgs: [acme] });

    // Action
    const action = () => deletion.assertDeletable(undefined);

    // Assert
    expect(action).toThrow(RuleViolationError);
    expect(action).toThrow(
      "You are the last member of the organization 'Acme'. Invite another member, or delete it along with your account."
    );
  });

  test("should say them when several orgs go with the account", () => {
    // Setup
    const deletion = assess({ lastMemberOrgs: [acme, beta] });

    // Action
    const action = () => deletion.assertDeletable(undefined);

    // Assert
    expect(action).toThrow(
      "You are the last member of the organizations 'Acme', 'Beta'. Invite another member, or delete them along with your account."
    );
  });

  test.each([
    ["an organization the caller never saw", [acme.id]],
    ["an organization that is no longer theirs alone", [acme.id, beta.id, "org-3"]],
    ["a different organization", [acme.id, "org-3"]]
  ])("should refuse when the server list has %s", (_, confirmed) => {
    // Setup
    const deletion = assess({ lastMemberOrgs: [acme, beta] });

    // Action
    const action = () => deletion.assertDeletable(confirmed);

    // Assert
    expect(action).toThrow(
      "The organizations you are the last member of have changed. You are now the last member of the organizations 'Acme', 'Beta'. Review them and try again; nothing was deleted."
    );
  });

  test("should refuse confirmed orgs once the user is no longer the last member of any", () => {
    // Action
    const action = () => assess().assertDeletable([acme.id]);

    // Assert
    expect(action).toThrow(
      "You are no longer the last member of any organization. Review your account deletion and try again; nothing was deleted."
    );
  });

  test("should refuse the only server admin before anything else", () => {
    // Setup
    const deletion = assess({ isOnlyServerAdmin: true, lastAdminOrgs: [{ ...beta, rootOrgId: null }] });

    // Action
    const action = () => deletion.assertDeletable(undefined);

    // Assert
    expect(action).toThrow(
      "Cannot delete the only server admin on this instance. Promote another user to server admin before deleting this account."
    );
  });

  test("should refuse the only admin of an org with other members before checking the confirmation", () => {
    // Setup
    const deletion = assess({ lastMemberOrgs: [acme], lastAdminOrgs: [{ ...beta, rootOrgId: null }] });

    // Action
    const action = () => deletion.assertDeletable([acme.id]);

    // Assert
    expect(action).toThrow(
      "You are the only admin of the organization 'Beta'. Promote another member to admin before deleting your account."
    );
  });
});

describe("AccountDeletion refusals raised during the deletion", () => {
  test("should name the org a login cannot delete, with the reason, as a permission refusal", () => {
    // Action
    const error = AccountDeletion.loginCannotDeleteOrg(beta, "Login with SAML SSO to access this resource.");

    // Assert
    expect(error).toBeInstanceOf(PermissionDeniedError);
    expect(error.message).toBe(
      "Your current login cannot delete the organization 'Beta': Login with SAML SSO to access this resource. Log in to that organization and delete it, or delete your account from there; nothing was deleted."
    );
  });

  test("should name the org another member joined and the orgs the user became the only admin of", () => {
    // Action
    const joined = AccountDeletion.memberJoined(acme);
    const lastAdmin = AccountDeletion.becameLastAdmin([acme, beta]);

    // Assert
    expect(joined.message).toBe(
      "Another member joined the organization 'Acme' while your account was being deleted, so the organization and your account were kept. Review your account deletion and try again."
    );
    expect(lastAdmin.message).toBe(
      "You are now the only admin of the organizations 'Acme', 'Beta'. Promote another member to admin before deleting your account."
    );
  });
});
