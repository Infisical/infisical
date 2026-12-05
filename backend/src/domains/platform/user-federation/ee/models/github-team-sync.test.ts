import { RuleViolationError } from "@app/domains/lib/errors";

import {
  assertGithubGroupMembersLinked,
  buildGithubMemberMatcher,
  describeUnmatchedGithubMembers,
  mapGithubTeamsByName
} from "./github-team-sync";

describe("mapGithubTeamsByName", () => {
  test("uses lowercase names as Infisical group keys", () => {
    const teams = [{ name: "Platform" }, { name: "Security Operations" }];

    expect([...mapGithubTeamsByName(teams).keys()]).toEqual(["platform", "security operations"]);
  });

  test("fails before syncing teams that map to the same lowercase group name", () => {
    expect(() => mapGithubTeamsByName([{ name: "Platform" }, { name: "platform" }])).toThrow(
      /both map to the Infisical group 'platform'.*No group changes were applied/
    );
    expect(() => mapGithubTeamsByName([{ name: "Platform" }, { name: "platform" }])).toThrow(RuleViolationError);
  });
});

describe("buildGithubMemberMatcher", () => {
  const alias = (externalId: string, userId: string, isEmailVerified = true) => ({
    externalId,
    userId,
    isEmailVerified
  });
  const githubMember = (databaseId: number | null, login = "any-login") => ({ databaseId, login });

  test("matches the exact GitHub account ID", () => {
    const match = buildGithubMemberMatcher([alias("123", "user-a")], new Set(["user-a"]));

    expect(match(githubMember(123, "renamed-user"))).toBe("user-a");
  });

  test("does not infer a match from the GitHub login", () => {
    const match = buildGithubMemberMatcher([alias("123", "user-a")], new Set(["user-a"]));

    expect(match(githubMember(456, "123"))).toBeUndefined();
  });

  test("ignores an alias whose email has not been verified", () => {
    const match = buildGithubMemberMatcher([alias("123", "user-a", false)], new Set(["user-a"]));

    expect(match(githubMember(123))).toBeUndefined();
  });

  test("ignores an alias whose user is not an active organization member", () => {
    const match = buildGithubMemberMatcher([alias("123", "user-a")], new Set(["user-b"]));

    expect(match(githubMember(123))).toBeUndefined();
  });

  test("ignores a GitHub member without a database ID", () => {
    const match = buildGithubMemberMatcher([alias("123", "user-a")], new Set(["user-a"]));

    expect(match(githubMember(null))).toBeUndefined();
  });
});

describe("assertGithubGroupMembersLinked", () => {
  const activeUsers = [
    { id: "user-a", email: "alice@example.com" },
    { id: "user-b", email: "bob@example.com" }
  ];

  test("allows reconciliation when every existing member has a verified GitHub link", () => {
    expect(() =>
      assertGithubGroupMembersLinked({
        currentUserIds: new Set(["user-a", "user-b"]),
        linkedUserIds: new Set(["user-a", "user-b"]),
        activeUsers
      })
    ).not.toThrow();
  });

  test("stops reconciliation before changes when an existing member has no verified GitHub link", () => {
    expect(() =>
      assertGithubGroupMembersLinked({
        currentUserIds: new Set(["user-a", "user-b"]),
        linkedUserIds: new Set(["user-a"]),
        activeUsers,
        noChangesApplied: true
      })
    ).toThrow(/bob@example\.com.*No changes were applied/);
  });
});

describe("describeUnmatchedGithubMembers", () => {
  test("names the first ten logins in order and counts the rest", () => {
    const logins = new Set(Array.from({ length: 12 }, (_, index) => `login-${String(index).padStart(2, "0")}`));

    expect(describeUnmatchedGithubMembers(logins)).toBe(
      `Skipped 12 GitHub team members without a verified Infisical GitHub link (${[...logins].slice(0, 10).join(", ")} and 2 more). Ask them to sign in with GitHub, then run the sync again.`
    );
  });
});
