import { Octokit } from "@octokit/core";
import { paginateGraphql } from "@octokit/plugin-paginate-graphql";
import { Octokit as OctokitRest } from "@octokit/rest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";
import { retryWithBackoff } from "@app/lib/retry";

import {
  TGithubAccess,
  TGithubClient,
  TGithubOrganizationInfo,
  TGithubTeam,
  TGithubTeamMember,
  TGithubUserTeams
} from "../../services/dependencies";

const OctokitWithPlugin = Octokit.plugin(paginateGraphql);

type TGithubGraphql = Pick<Octokit, "graphql">;
type TGithubPaginatingGraphql = Pick<InstanceType<typeof OctokitWithPlugin>, "graphql">;
type TGithubRest = Pick<OctokitRest, "rest">;

// The Octokit instances a call uses, so a test can stand in for GitHub. Each takes the timeout of the requests it
// makes; none is given for the team listing, which times each page itself.
export type TGithubApiFactory = {
  rest(accessToken: string | undefined, timeoutMs: number): TGithubRest;
  graphql(accessToken: string): TGithubGraphql;
  paginatingGraphql(accessToken: string, timeoutMs: number): TGithubPaginatingGraphql;
};

const defaultApis: TGithubApiFactory = {
  rest: (accessToken, timeoutMs) =>
    new OctokitRest({ auth: accessToken, request: { signal: AbortSignal.timeout(timeoutMs) } }),
  graphql: (accessToken) => new Octokit({ auth: accessToken }),
  paginatingGraphql: (accessToken, timeoutMs) =>
    new OctokitWithPlugin({ auth: accessToken, request: { signal: AbortSignal.timeout(timeoutMs) } })
};

// The sync only reads from GitHub, so read:org is the whole requirement.
const teamAccessDeniedMessage = (organizationName: string) =>
  `GitHub denied access to the teams in organization '${organizationName}'. A classic access token needs the 'read:org' scope. A fine-grained token needs Organization permissions > Members set to read, with the organization as its resource owner. GitHub also hides secret teams from anyone who is not an organization owner or a member of the team.`;

// GitHub 502s when one page resolves too many nodes, and nesting members under teams multiplies it.
const TEAMS_PAGE_SIZE = 20;
const TEAM_MEMBERS_PAGE_SIZE = 100;
const MAX_PAGES = 500;
const TEAMS_REQUEST_TIMEOUT_MS = 30_000;
const ORGANIZATION_CHECK_TIMEOUT_MS = 5000;
const TOKEN_CHECK_TIMEOUT_MS = 10_000;

type TPageInfo = { hasNextPage: boolean; endCursor: string | null };

type TTeamMembersConnection = {
  edges: { node: TGithubTeamMember }[];
  pageInfo: TPageInfo;
};

type TOrgTeamsResponse = {
  organization: {
    teams: {
      edges: {
        node: {
          slug: string;
          name: string;
          description: string | null;
          members: TTeamMembersConnection;
        };
      }[];
      pageInfo: TPageInfo;
    };
  };
};

type TTeamMembersResponse = {
  organization: {
    team: { members: TTeamMembersConnection } | null;
  };
};

type TUserTeamsResponse = {
  organization: { teams: { totalCount: number; edges: { node: { name: string; description: string } }[] } };
};

interface IGithubApiError extends Error {
  status?: number;
  response?: { status?: number };
}

const statusOf = (error: unknown) => {
  const githubError = error as IGithubApiError;
  return githubError.status || githubError.response?.status;
};

const ORG_TEAMS_QUERY = `
  query orgTeams($org: String!, $cursor: String, $teamsPageSize: Int!, $membersPageSize: Int!) {
    organization(login: $org) {
      teams(first: $teamsPageSize, after: $cursor) {
        edges {
          node {
            slug
            name
            description
            members(first: $membersPageSize) {
              edges {
                node {
                  login
                  databaseId
                }
              }
              pageInfo {
                hasNextPage
                endCursor
              }
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
`;

const TEAM_MEMBERS_QUERY = `
  query teamMembers($org: String!, $slug: String!, $cursor: String, $membersPageSize: Int!) {
    organization(login: $org) {
      team(slug: $slug) {
        members(first: $membersPageSize, after: $cursor) {
          edges {
            node {
              login
              databaseId
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  }
`;

const USER_TEAMS_QUERY = `
      query orgTeams($cursor: String,$org: String!, $username: String!){
        organization(login: $org) {
          teams(first: 100, userLogins: [$username], after: $cursor) {
            totalCount
            edges {
              node {
                name
                description
              }
            }
            pageInfo {
              hasNextPage
              endCursor
            }
          }
        }
      }
      `;

const nextCursor = (pageInfo: TPageInfo) => (pageInfo.hasNextPage ? pageInfo.endCursor : null);

export class GithubClient implements TGithubClient {
  constructor(private readonly apis: TGithubApiFactory = defaultApis) {}

  async assertOrganizationReadable({
    accessToken,
    organizationName
  }: {
    accessToken?: string | null;
    organizationName: string;
  }) {
    const { data } = await this.apis.rest(accessToken ?? undefined, ORGANIZATION_CHECK_TIMEOUT_MS).rest.orgs.get({
      org: organizationName
    });
    if (data.login.toLowerCase() !== organizationName.toLowerCase())
      throw new RuleViolationError({ message: "Invalid GitHub organisation" });
  }

  async assertStoredTokenUsable({ accessToken, organizationName }: TGithubAccess) {
    try {
      const { rest } = this.apis.rest(accessToken, TOKEN_CHECK_TIMEOUT_MS);
      await rest.orgs.get({ org: organizationName });
      await rest.users.getAuthenticated();
    } catch (error) {
      throw new RuleViolationError({
        message: "Stored GitHub access token is invalid or expired. Please set a new token.",
        cause: error
      });
    }
  }

  async validateToken({ accessToken, organizationName }: TGithubAccess): Promise<TGithubOrganizationInfo> {
    try {
      const { data: org } = await this.apis.rest(accessToken, TOKEN_CHECK_TIMEOUT_MS).rest.orgs.get({
        org: organizationName
      });

      await this.apis
        .paginatingGraphql(accessToken, TOKEN_CHECK_TIMEOUT_MS)
        .graphql(`query($org: String!) { organization(login: $org) { id name } }`, {
          org: organizationName
        });

      return {
        id: org.id,
        login: org.login,
        name: org.name || org.login,
        publicRepos: org.public_repos,
        privateRepos: org.owned_private_repos || 0
      };
    } catch (error) {
      logger.error(error, `GitHub token validation failed for org ${organizationName}`);

      const statusCode = statusOf(error);
      if (statusCode) {
        if (statusCode === 401) {
          throw new RuleViolationError({
            message: "GitHub access token is invalid or expired.",
            cause: error
          });
        }
        if (statusCode === 403) {
          throw new RuleViolationError({
            message: teamAccessDeniedMessage(organizationName),
            cause: error
          });
        }
        if (statusCode === 404) {
          throw new RuleViolationError({
            message: `Organization '${organizationName}' not found or access token does not have access to it.`,
            cause: error
          });
        }
      }

      throw new RuleViolationError({
        message: `GitHub token validation failed: ${(error as Error).message}`,
        cause: error
      });
    }
  }

  async listTeams({ accessToken, organizationName }: TGithubAccess): Promise<TGithubTeam[]> {
    try {
      return await this.fetchTeams(this.apis.graphql(accessToken), organizationName);
    } catch (err) {
      if (err instanceof RuleViolationError) throw err;
      logger.error(err, "GitHub GraphQL error for batched team sync");

      const statusCode = statusOf(err);
      if (statusCode) {
        if (statusCode === 401) {
          throw new RuleViolationError({
            message: "GitHub access token is invalid or expired. Please provide a new token.",
            cause: err
          });
        }
        if (statusCode === 403) {
          throw new RuleViolationError({ message: teamAccessDeniedMessage(organizationName), cause: err });
        }
        if (statusCode === 404) {
          throw new RuleViolationError({
            message: `Organization ${organizationName} not found or access token does not have sufficient permissions to read it.`,
            cause: err
          });
        }
        if (statusCode >= 500) {
          throw new RuleViolationError({
            message: `GitHub did not respond in time while listing teams for organization ${organizationName}. Please try again later.`,
            cause: err
          });
        }
      }

      if ((err as Error)?.message?.includes("Although you appear to have the correct authorization credential")) {
        throw new RuleViolationError({
          message:
            "Organization has restricted OAuth app access. Please check that: 1) Your organization has approved the Infisical OAuth application, 2) The token owner has sufficient organization permissions.",
          cause: err
        });
      }
      throw new RuleViolationError({
        message: `GitHub GraphQL query failed: ${(err as Error)?.message}`,
        cause: err
      });
    }
  }

  async listUserTeams({ accessToken, organizationName }: TGithubAccess): Promise<TGithubUserTeams> {
    const { data: membership } = await this.apis
      .rest(accessToken, ORGANIZATION_CHECK_TIMEOUT_MS)
      .rest.orgs.getMembershipForAuthenticatedUser({
        org: organizationName
      })
      .catch((err) => {
        logger.error(err, "User not part of GitHub synced organization");
        throw new RuleViolationError({ message: "User not part of GitHub synced organization", cause: err });
      });
    const login = membership?.user?.login;
    if (!login) throw new RuleViolationError({ message: "User not part of GitHub synced organization" });

    const data = await this.apis
      .paginatingGraphql(accessToken, ORGANIZATION_CHECK_TIMEOUT_MS)
      .graphql.paginate<TUserTeamsResponse>(USER_TEAMS_QUERY, { org: organizationName, username: login })
      .catch((err) => {
        if ((err as Error)?.message?.includes("Although you appear to have the correct authorization credential")) {
          throw new RuleViolationError({
            message:
              "Please check your organization have approved Infisical Oauth application. For more info: https://infisical.com/docs/documentation/platform/github-org-sync#troubleshooting",
            cause: err
          });
        }
        throw new RuleViolationError({ message: (err as Error)?.message, cause: err });
      });

    return { login, teams: data.organization.teams?.edges?.map((edge) => edge.node) ?? [] };
  }

  // eslint-disable-next-line class-methods-use-this
  private async fetchTeams(octokit: TGithubGraphql, org: string): Promise<TGithubTeam[]> {
    const graphql = <T>(query: string, variables: Record<string, string | number | null>) =>
      retryWithBackoff(() =>
        octokit.graphql<T>(query, {
          ...variables,
          request: { signal: AbortSignal.timeout(TEAMS_REQUEST_TIMEOUT_MS) }
        })
      );

    const teams: (TGithubTeam & { membersCursor: string | null })[] = [];

    let teamsCursor: string | null = null;
    let teamsPage = 0;
    do {
      // eslint-disable-next-line no-await-in-loop
      const data: TOrgTeamsResponse = await graphql<TOrgTeamsResponse>(ORG_TEAMS_QUERY, {
        org,
        cursor: teamsCursor,
        teamsPageSize: TEAMS_PAGE_SIZE,
        membersPageSize: TEAM_MEMBERS_PAGE_SIZE
      });
      const connection = data.organization.teams;
      connection.edges.forEach(({ node }) => {
        teams.push({
          slug: node.slug,
          name: node.name,
          description: node.description,
          members: node.members.edges.map((edge) => edge.node),
          membersCursor: nextCursor(node.members.pageInfo)
        });
      });
      teamsCursor = nextCursor(connection.pageInfo);
      teamsPage += 1;
    } while (teamsCursor && teamsPage < MAX_PAGES);

    if (teamsCursor) {
      logger.warn({ org, fetchedTeams: teams.length }, "GitHub org team sync hit the page cap; team list truncated");
    }

    for (const team of teams) {
      let membersPage = 1;
      while (team.membersCursor && membersPage < MAX_PAGES) {
        // eslint-disable-next-line no-await-in-loop
        const data: TTeamMembersResponse = await graphql<TTeamMembersResponse>(TEAM_MEMBERS_QUERY, {
          org,
          slug: team.slug,
          cursor: team.membersCursor,
          membersPageSize: TEAM_MEMBERS_PAGE_SIZE
        });
        const connection = data.organization.team?.members;
        if (!connection) {
          throw new RuleViolationError({
            message: `GitHub team '${team.slug}' was renamed or deleted while its members were being listed. Please run the sync again.`
          });
        }
        team.members.push(...connection.edges.map((edge) => edge.node));
        team.membersCursor = nextCursor(connection.pageInfo);
        membersPage += 1;
      }

      if (team.membersCursor) {
        throw new RuleViolationError({
          message: `GitHub team '${team.slug}' has more members than can be synced (${MAX_PAGES * TEAM_MEMBERS_PAGE_SIZE} member limit).`
        });
      }
    }

    return teams.map(({ slug, name, description, members }) => ({ slug, name, description, members }));
  }
}
