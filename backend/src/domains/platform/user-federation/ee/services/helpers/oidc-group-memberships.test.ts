import { describe, expect, test, vi } from "vitest";

import { ExternalSystemError } from "@app/domains/lib/errors";

import {
  readOidcGroupsClaim,
  resolveOidcGroupMembershipChanges,
  resolveOidcSignInGroups
} from "./oidc-group-memberships";

const makeGroup = (id: string, name: string) => ({ id, name });
const makeMembership = (groupId: string, groupName: string) => ({ groupId, groupName });

describe("resolveOidcGroupMembershipChanges", () => {
  test("matches IdP group claims to org groups case-insensitively when adding", () => {
    const { groupsToAddUserTo, groupsToRemoveUserFrom } = resolveOidcGroupMembershipChanges({
      idpGroups: ["engineering", "DESIGN"],
      userGroupMemberships: [],
      orgGroups: [makeGroup("1", "Engineering"), makeGroup("2", "Design"), makeGroup("3", "Sales")]
    });

    expect(groupsToAddUserTo.map((g) => g.name).sort()).toEqual(["Design", "Engineering"]);
    expect(groupsToRemoveUserFrom).toEqual([]);
  });

  test("does not re-add a group the user already belongs to (case-insensitive)", () => {
    const { groupsToAddUserTo, groupsToRemoveUserFrom } = resolveOidcGroupMembershipChanges({
      idpGroups: ["ENGINEERING"],
      userGroupMemberships: [makeMembership("1", "Engineering")],
      orgGroups: [makeGroup("1", "Engineering")]
    });

    expect(groupsToAddUserTo).toEqual([]);
    expect(groupsToRemoveUserFrom).toEqual([]);
  });

  test("removes the user from groups no longer present in the claim (case-insensitive)", () => {
    const { groupsToAddUserTo, groupsToRemoveUserFrom } = resolveOidcGroupMembershipChanges({
      idpGroups: ["design"],
      userGroupMemberships: [makeMembership("1", "Engineering"), makeMembership("2", "Design")],
      orgGroups: [makeGroup("1", "Engineering"), makeGroup("2", "Design")]
    });

    expect(groupsToAddUserTo).toEqual([]);
    expect(groupsToRemoveUserFrom.map((g) => g.name)).toEqual(["Engineering"]);
  });

  test("adds the user to every case-variant when the org has groups differing only by case", () => {
    const { groupsToAddUserTo } = resolveOidcGroupMembershipChanges({
      idpGroups: ["engineering"],
      userGroupMemberships: [],
      orgGroups: [makeGroup("1", "Engineering"), makeGroup("2", "engineering")]
    });

    expect(groupsToAddUserTo.map((g) => g.id).sort()).toEqual(["1", "2"]);
  });

  test("adds the user to a case-variant they have not joined even when already in another variant", () => {
    // User is in "Engineering" (id 1) but not "engineering" (id 2). A name-based "already member"
    // check would wrongly skip id 2; keying on group ID adds them to the variant they actually lack.
    const { groupsToAddUserTo } = resolveOidcGroupMembershipChanges({
      idpGroups: ["engineering"],
      userGroupMemberships: [makeMembership("1", "Engineering")],
      orgGroups: [makeGroup("1", "Engineering"), makeGroup("2", "engineering")]
    });

    expect(groupsToAddUserTo.map((g) => g.id)).toEqual(["2"]);
  });

  test("only removes groups the user is actually a member of, even when a case-variant exists", () => {
    // The user is a member of "Engineering" (id 1); a case-variant "engineering" (id 2) also exists
    // but the user never joined it, so it must not be queued for removal.
    const { groupsToRemoveUserFrom } = resolveOidcGroupMembershipChanges({
      idpGroups: [],
      userGroupMemberships: [makeMembership("1", "Engineering")],
      orgGroups: [makeGroup("1", "Engineering"), makeGroup("2", "engineering")]
    });

    expect(groupsToRemoveUserFrom.map((g) => g.id)).toEqual(["1"]);
  });
});

describe("readOidcGroupsClaim", () => {
  test("reads a single name or a list under the configured claim", () => {
    // Setup
    const claims = {
      memberof: "CN=Admins,OU=Groups,DC=corp,DC=example",
      groups: ["engineering", "design"]
    };

    // Action
    const results = [readOidcGroupsClaim(claims, "memberof"), readOidcGroupsClaim(claims, "groups")];

    // Assert
    expect(results).toEqual([["CN=Admins,OU=Groups,DC=corp,DC=example"], ["engineering", "design"]]);
  });

  test("says nothing when the claim is missing or null, unlike an empty list", () => {
    // Action
    const results = [
      readOidcGroupsClaim({}, "groups"),
      readOidcGroupsClaim({ groups: null }, "groups"),
      readOidcGroupsClaim({ groups: [] }, "groups")
    ];

    // Assert
    expect(results).toEqual([undefined, undefined, []]);
  });

  test.each([
    ["a list with entries that aren't names", ["engineering", 7, null, "design"]],
    ["an object", { admin: true }],
    ["a number", 42]
  ])("refuses %s rather than reading part of it", (_, value) => {
    // Action
    const read = () => readOidcGroupsClaim({ memberof: value }, "memberof");

    // Assert
    expect(read).toThrow(ExternalSystemError);
    expect(read).toThrow("Your identity provider sent the 'memberof' claim in a format Infisical can't read");
  });
});

describe("resolveOidcSignInGroups", () => {
  test("uses the ID token's claim without reading userinfo", async () => {
    // Setup
    const readUserinfo = vi.fn();

    // Action
    const groups = await resolveOidcSignInGroups({
      idTokenClaims: { memberof: ["admins"] },
      claimName: "memberof",
      syncsGroups: true,
      readUserinfo
    });

    // Assert
    expect(groups).toEqual(["admins"]);
    expect(readUserinfo).not.toHaveBeenCalled();
  });

  test("reads the claim from userinfo when group sync needs it and the ID token lacks it", async () => {
    // Setup
    const readUserinfo = vi.fn().mockResolvedValue({ sub: "ext-1", memberof: ["admins", "devs"] });

    // Action
    const groups = await resolveOidcSignInGroups({
      idTokenClaims: { sub: "ext-1" },
      claimName: "memberof",
      syncsGroups: true,
      readUserinfo
    });

    // Assert
    expect(groups).toEqual(["admins", "devs"]);
    expect(readUserinfo).toHaveBeenCalledTimes(1);
  });

  test("doesn't read userinfo when groups aren't synced or the issuer has no userinfo endpoint", async () => {
    // Setup
    const readUserinfo = vi.fn();

    // Action
    const results = await Promise.all([
      resolveOidcSignInGroups({ idTokenClaims: {}, claimName: "groups", syncsGroups: false, readUserinfo }),
      resolveOidcSignInGroups({ idTokenClaims: {}, claimName: "groups", syncsGroups: true })
    ]);

    // Assert
    expect(results).toEqual([undefined, undefined]);
    expect(readUserinfo).not.toHaveBeenCalled();
  });

  test("doesn't read the claim when groups aren't synced, so a malformed one doesn't stop the sign-in", async () => {
    // Action
    const groups = await resolveOidcSignInGroups({
      idTokenClaims: { memberof: ["admins", 7] },
      claimName: "memberof",
      syncsGroups: false
    });

    // Assert
    expect(groups).toBeUndefined();
  });

  test("stops the sign-in when userinfo sends a malformed claim", async () => {
    // Setup
    const readUserinfo = vi.fn().mockResolvedValue({ sub: "ext-1", memberof: ["admins", { cn: "devs" }] });

    // Action
    const result = resolveOidcSignInGroups({
      idTokenClaims: { sub: "ext-1" },
      claimName: "memberof",
      syncsGroups: true,
      readUserinfo
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Your identity provider sent the 'memberof' claim in a format Infisical can't read"
    );
  });

  test("stops the sign-in with a readable error when userinfo can't be read", async () => {
    // Setup
    const readUserinfo = vi.fn().mockRejectedValue(new Error("userinfo sub mismatch"));

    // Action
    const result = resolveOidcSignInGroups({
      idTokenClaims: {},
      claimName: "memberof",
      syncsGroups: true,
      readUserinfo
    });

    // Assert
    await expect(result).rejects.toThrow(ExternalSystemError);
    await expect(result).rejects.toThrow(
      "Failed to read the 'memberof' claim from your identity provider's userinfo endpoint"
    );
  });
});
