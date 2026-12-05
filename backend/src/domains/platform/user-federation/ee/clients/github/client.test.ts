import { describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import { GithubClient, TGithubApiFactory } from "./client";

vi.mock("@app/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("@app/lib/retry", () => ({
  retryWithBackoff: <T>(fn: () => Promise<T>) => fn()
}));

type TVariables = { cursor: string | null; slug?: string; teamsPageSize?: number; membersPageSize?: number };

const page = <T>(nodes: T[], endCursor: string | null) => ({
  edges: nodes.map((node) => ({ node })),
  pageInfo: { hasNextPage: endCursor !== null, endCursor }
});

const team = (slug: string, members: string[], membersCursor: string | null = null) => ({
  slug,
  name: slug.toUpperCase(),
  description: null,
  members: page(
    members.map((login) => ({ login, databaseId: Number(login.slice(1)) })),
    membersCursor
  )
});

const githubError = (status: number, message = "github error") => Object.assign(new Error(message), { status });

const ACCESS = { accessToken: "token", organizationName: "acme" };

const buildClient = (overrides: Partial<TGithubApiFactory> = {}) => {
  const apis: TGithubApiFactory = {
    rest: () => {
      throw new Error("rest api not stubbed");
    },
    graphql: () => {
      throw new Error("graphql api not stubbed");
    },
    paginatingGraphql: () => {
      throw new Error("paginating graphql api not stubbed");
    },
    ...overrides
  };
  return new GithubClient(apis);
};

const buildTeamsClient = (handler: (query: string, variables: TVariables) => unknown) => {
  const graphql = vi.fn(async (query: string, variables: TVariables) => handler(query, variables));
  return { client: buildClient({ graphql: () => ({ graphql }) as never }), graphql };
};

describe("GithubClient.listTeams", () => {
  test("should follow the team cursor across pages and flatten members", async () => {
    // Setup
    const { client, graphql } = buildTeamsClient((_query, { cursor }) => {
      if (cursor === null) {
        return { organization: { teams: page([team("a", ["u1", "u2"])], "c1") } };
      }
      return { organization: { teams: page([team("b", ["u3"])], null) } };
    });

    // Action
    const teams = await client.listTeams(ACCESS);

    // Assert
    expect(teams).toEqual([
      {
        slug: "a",
        name: "A",
        description: null,
        members: [
          { login: "u1", databaseId: 1 },
          { login: "u2", databaseId: 2 }
        ]
      },
      { slug: "b", name: "B", description: null, members: [{ login: "u3", databaseId: 3 }] }
    ]);
    expect(graphql).toHaveBeenCalledTimes(2);
    expect(graphql.mock.calls[0][0]).toContain("databaseId");
    expect(graphql.mock.calls[1][1]).toMatchObject({ cursor: "c1", org: "acme" });
  });

  test("should paginate members separately for teams whose members exceed one page", async () => {
    // Setup
    const { client, graphql } = buildTeamsClient((query, { cursor, slug }) => {
      if (query.includes("query orgTeams")) {
        return {
          organization: {
            teams: page([team("big", ["u1"], "m1"), team("small", ["u9"])], null)
          }
        };
      }
      expect(slug).toBe("big");
      if (cursor === "m1") {
        return { organization: { team: { members: page([{ login: "u2", databaseId: 2 }], "m2") } } };
      }
      return { organization: { team: { members: page([{ login: "u3", databaseId: 3 }], null) } } };
    });

    // Action
    const teams = await client.listTeams(ACCESS);

    // Assert
    expect(teams.find((t) => t.slug === "big")?.members).toEqual([
      { login: "u1", databaseId: 1 },
      { login: "u2", databaseId: 2 },
      { login: "u3", databaseId: 3 }
    ]);
    expect(teams.find((t) => t.slug === "small")?.members).toEqual([{ login: "u9", databaseId: 9 }]);
    expect(graphql).toHaveBeenCalledTimes(3);
  });

  test("should fail instead of returning a partial member list when the team disappears mid-pagination", async () => {
    // Setup
    const { client } = buildTeamsClient((query) => {
      if (query.includes("query orgTeams")) {
        return { organization: { teams: page([team("big", ["u1"], "m1")], null) } };
      }
      return { organization: { team: null } };
    });

    // Action
    const result = client.listTeams(ACCESS);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "GitHub team 'big' was renamed or deleted while its members were being listed. Please run the sync again."
    );
  });

  test("should pass a per-request abort signal", async () => {
    // Setup
    const { client, graphql } = buildTeamsClient(() => ({ organization: { teams: page([], null) } }));

    // Action
    await client.listTeams(ACCESS);

    // Assert
    const options = graphql.mock.calls[0][1] as unknown as { request: { signal: AbortSignal } };
    expect(options.request.signal).toBeInstanceOf(AbortSignal);
  });

  test("should count the member page nested in the team response toward the page limit", async () => {
    // Setup
    const { client, graphql } = buildTeamsClient((query) => {
      if (query.includes("query orgTeams")) {
        return { organization: { teams: page([team("big", ["u1"], "next")], null) } };
      }
      return { organization: { team: { members: page([], "next") } } };
    });

    // Action
    const result = client.listTeams(ACCESS);

    // Assert
    await expect(result).rejects.toThrow(/50000 member limit/);
    expect(graphql).toHaveBeenCalledTimes(500);
  });

  test.each([
    [401, "GitHub access token is invalid or expired. Please provide a new token."],
    [
      403,
      "GitHub denied access to the teams in organization 'acme'. A classic access token needs the 'read:org' scope."
    ],
    [404, "Organization acme not found or access token does not have sufficient permissions to read it."],
    [502, "GitHub did not respond in time while listing teams for organization acme. Please try again later."]
  ])("should explain a %i from GitHub", async (status, message) => {
    // Setup
    const { client } = buildTeamsClient(() => {
      throw githubError(status);
    });

    // Action
    const result = client.listTeams(ACCESS);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(message);
  });

  test("should name the restricted OAuth app access when GitHub reports it", async () => {
    // Setup
    const { client } = buildTeamsClient(() => {
      throw new Error(
        "Although you appear to have the correct authorization credential, the organization has an IP allow list"
      );
    });

    // Action
    const result = client.listTeams(ACCESS);

    // Assert
    await expect(result).rejects.toThrow("Organization has restricted OAuth app access.");
  });

  test("should report any other failure with GitHub's message", async () => {
    // Setup
    const { client } = buildTeamsClient(() => {
      throw new Error("socket hang up");
    });

    // Action
    const result = client.listTeams(ACCESS);

    // Assert
    await expect(result).rejects.toThrow("GitHub GraphQL query failed: socket hang up");
  });
});

describe("GithubClient.assertOrganizationReadable", () => {
  const clientReturning = (login: string) =>
    buildClient({ rest: () => ({ rest: { orgs: { get: async () => ({ data: { login } }) } } }) as never });

  test("should accept an organization whose login differs only in case", async () => {
    // Setup
    const client = clientReturning("Acme");

    // Action
    const result = client.assertOrganizationReadable(ACCESS);

    // Assert
    await expect(result).resolves.toBeUndefined();
  });

  test("should refuse an organization GitHub answers with another login", async () => {
    // Setup
    const client = clientReturning("other");

    // Action
    const result = client.assertOrganizationReadable(ACCESS);

    // Assert
    await expect(result).rejects.toThrow("Invalid GitHub organisation");
  });

  test("should call GitHub without a token when none is given", async () => {
    // Setup
    const rest = vi.fn(() => ({ rest: { orgs: { get: async () => ({ data: { login: "acme" } }) } } }) as never);
    const client = buildClient({ rest });

    // Action
    await client.assertOrganizationReadable({ accessToken: null, organizationName: "acme" });

    // Assert
    expect(rest).toHaveBeenCalledWith(undefined, 5000);
  });

  test("should let an error GitHub raised through unchanged", async () => {
    // Setup
    const failure = githubError(404, "Not Found");
    const client = buildClient({
      rest: () =>
        ({
          rest: {
            orgs: {
              get: async () => {
                throw failure;
              }
            }
          }
        }) as never
    });

    // Action
    const result = client.assertOrganizationReadable(ACCESS);

    // Assert
    await expect(result).rejects.toBe(failure);
  });
});

describe("GithubClient.assertStoredTokenUsable", () => {
  test("should tell the admin to set a new token when GitHub refuses the stored one", async () => {
    // Setup
    const client = buildClient({
      rest: () =>
        ({
          rest: {
            orgs: { get: async () => ({}) },
            users: {
              getAuthenticated: async () => {
                throw githubError(401);
              }
            }
          }
        }) as never
    });

    // Action
    const result = client.assertStoredTokenUsable(ACCESS);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("Stored GitHub access token is invalid or expired. Please set a new token.");
  });
});

describe("GithubClient.validateToken", () => {
  const validating = (failure?: Error) =>
    buildClient({
      rest: () =>
        ({
          rest: {
            orgs: {
              get: async () => {
                if (failure) throw failure;
                return {
                  data: { id: 7, login: "acme", name: null, public_repos: 3, owned_private_repos: undefined }
                };
              }
            }
          }
        }) as never,
      paginatingGraphql: () => ({ graphql: async () => ({}) }) as never
    });

  test("should return the organization's details, falling back to its login for a missing name", async () => {
    // Setup
    const client = validating();

    // Action
    const info = await client.validateToken(ACCESS);

    // Assert
    expect(info).toEqual({ id: 7, login: "acme", name: "acme", publicRepos: 3, privateRepos: 0 });
  });

  test.each([
    [401, "GitHub access token is invalid or expired."],
    [403, "GitHub denied access to the teams in organization 'acme'."],
    [404, "Organization 'acme' not found or access token does not have access to it."]
  ])("should explain a %i from GitHub", async (status, message) => {
    // Setup
    const client = validating(githubError(status));

    // Action
    const result = client.validateToken(ACCESS);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(message);
  });

  test("should report any other failure with GitHub's message", async () => {
    // Setup
    const client = validating(new Error("socket hang up"));

    // Action
    const result = client.validateToken(ACCESS);

    // Assert
    await expect(result).rejects.toThrow("GitHub token validation failed: socket hang up");
  });
});

describe("GithubClient.listUserTeams", () => {
  const membership = (login?: string) =>
    ({
      rest: { orgs: { getMembershipForAuthenticatedUser: async () => ({ data: { user: login ? { login } : null } }) } }
    }) as never;

  test("should return the token owner's login and teams", async () => {
    // Setup
    const paginate = vi.fn(async () => ({
      organization: { teams: { totalCount: 1, edges: [{ node: { name: "platform", description: "d" } }] } }
    }));
    const client = buildClient({
      rest: () => membership("gh-user"),
      paginatingGraphql: () => ({ graphql: { paginate } }) as never
    });

    // Action
    const result = await client.listUserTeams(ACCESS);

    // Assert
    expect(result).toEqual({ login: "gh-user", teams: [{ name: "platform", description: "d" }] });
    expect(paginate).toHaveBeenCalledWith(expect.any(String), { org: "acme", username: "gh-user" });
  });

  test("should refuse a token whose owner is not in the organization", async () => {
    // Setup
    const client = buildClient({
      rest: () =>
        ({
          rest: {
            orgs: {
              getMembershipForAuthenticatedUser: async () => {
                throw githubError(404);
              }
            }
          }
        }) as never
    });

    // Action
    const result = client.listUserTeams(ACCESS);

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("User not part of GitHub synced organization");
  });

  test("should refuse a membership that names no user", async () => {
    // Setup
    const client = buildClient({ rest: () => membership() });

    // Action
    const result = client.listUserTeams(ACCESS);

    // Assert
    await expect(result).rejects.toThrow("User not part of GitHub synced organization");
  });

  test("should name the unapproved OAuth application when GitHub refuses the team query", async () => {
    // Setup
    const client = buildClient({
      rest: () => membership("gh-user"),
      paginatingGraphql: () =>
        ({
          graphql: {
            paginate: async () => {
              throw new Error("Although you appear to have the correct authorization credential, the organization");
            }
          }
        }) as never
    });

    // Action
    const result = client.listUserTeams(ACCESS);

    // Assert
    await expect(result).rejects.toThrow("Please check your organization have approved Infisical Oauth application.");
  });
});
