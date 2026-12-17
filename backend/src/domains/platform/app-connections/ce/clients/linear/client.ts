import { isAxiosError } from "axios";
import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { LinearConnectionMethod } from "../../models/providers/linear/linear-connection-enums";
import {
  TLinearComment,
  TLinearConnectionConfig,
  TLinearHistoryEntry,
  TLinearIssue,
  TLinearIssueHistory,
  TLinearIssueWithCommentPages,
  TLinearTeam,
  TLinearUser,
  TLinearWorkflowState
} from "../../models/providers/linear/linear-connection-types";
import {
  LINEAR_REQUEST_TIMEOUT_MS,
  LinearGraphqlError,
  linearErrorMessage,
  readLinearGraphqlErrors,
  TLinearGraphqlError
} from "./errors";

const LINEAR_API_URL = "https://api.linear.app/graphql";
const LINEAR_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const LINEAR_PAGE_SIZE = 250;
const LINEAR_MAX_PAGES = 4;

export const LINEAR_SITE_HOST = "linear.app";
export const LINEAR_ISSUE_IDENTIFIER_REGEX = new RE2("^[A-Z][A-Z0-9_]*-[1-9][0-9]*$");

export const linearConnectionOption = () => ({
  name: "Linear" as const,
  app: AppConnectionProvider.Linear as const,
  methods: Object.values(LinearConnectionMethod) as [LinearConnectionMethod.ApiKey]
});

const BEARER_PREFIX = "bearer ";
const ISSUE_FIELDS = `
  id
  identifier
  url
  title
  description
  priorityLabel
  createdAt
  updatedAt
  archivedAt
  trashed
  state { id name type }
  team { key name }
  project { name }
  assignee { id name displayName email active }
  creator { id name displayName email active }
  labels(first: 100) { nodes { name } }
`;

const HISTORY_PAGE_SIZE = 50;

const filterTypeByField: Record<string, string> = {
  users: "UserFilter",
  teams: "TeamFilter",
  workflowStates: "WorkflowStateFilter",
  issueLabels: "IssueLabelFilter"
};

export class LinearClient {
  constructor(private readonly connection: Pick<TLinearConnectionConfig, "credentials">) {}

  private static toAuthorizationHeader(apiKey: string) {
    const trimmed = apiKey.trim();
    return trimmed.toLowerCase().startsWith(BEARER_PREFIX) ? trimmed.slice(BEARER_PREFIX.length).trim() : trimmed;
  }

  private static newestFirst<T extends { id?: string | null; createdAt?: string | null }>(pages: T[][]) {
    const byId = new Map<string, T>();
    pages.flat().forEach((node, index) => byId.set(node.id ?? `index-${index}`, node));
    return [...byId.values()].sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? ""));
  }

  private static nameFilter(search?: string) {
    return search ? { name: { containsIgnoreCase: search } } : null;
  }

  async validateCredentials() {
    const config = this.connection as TLinearConnectionConfig;
    let workspaceId: string | undefined;
    let workspaceUrlKey: string | undefined;
    try {
      const data = await this.graphql<{ viewer?: { id: string }; organization?: { id?: string; urlKey?: string } }>(
        "query { viewer { id } organization { id urlKey } }",
        {}
      );
      workspaceId = data.organization?.id || undefined;
      workspaceUrlKey = data.organization?.urlKey || undefined;
    } catch (error) {
      const rejected =
        (error instanceof LinearGraphqlError && error.code === "AUTHENTICATION_ERROR") ||
        (isAxiosError(error) && error.response?.status === 401);
      throw new RuleViolationError({
        message: rejected
          ? "Unable to validate connection: Linear didn't accept this API key. Check that you copied the whole personal API key and that it hasn't been revoked."
          : `Unable to validate connection: ${linearErrorMessage(error)}`
      });
    }

    return { ...config.credentials, workspaceId, workspaceUrlKey };
  }

  async getIssue(
    identifier: string,
    { signal, commentCount = 0 }: { signal?: AbortSignal; commentCount?: number } = {}
  ) {
    const commentFields = "nodes { id body createdAt user { id name displayName email } } pageInfo { hasNextPage }";
    // Linear doesn't document which end of the list first and last read, so both are fetched and merged
    const comments = commentCount
      ? `commentsFirst: comments(first: ${commentCount}) { ${commentFields} } commentsLast: comments(last: ${commentCount}) { ${commentFields} }`
      : "";
    const data = await this.graphql<{ issue?: TLinearIssueWithCommentPages | null }>(
      `query Issue($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} ${comments} } }`,
      { id: identifier },
      signal
    );
    if (!data.issue) throw new LinearGraphqlError({ message: "Entity not found: Issue" });

    const { commentsFirst, commentsLast, ...issue } = data.issue;
    if (!commentCount) return issue as TLinearIssue;

    const merged = LinearClient.newestFirst<TLinearComment>([commentsFirst?.nodes ?? [], commentsLast?.nodes ?? []]);
    return {
      ...issue,
      comments: { nodes: merged.slice(0, commentCount) },
      hasMoreComments: merged.length > commentCount
    } as TLinearIssue;
  }

  async getIssueHistory(identifier: string, signal?: AbortSignal): Promise<TLinearIssueHistory> {
    const fields = `nodes {
    id createdAt actor { id name displayName email } botActor { name }
    fromStateId toStateId fromAssigneeId toAssigneeId
    fromTitle toTitle updatedDescription descriptionUpdatedBy { id } addedLabelIds removedLabelIds fromTeamId toTeamId
  } pageInfo { hasNextPage }`;
    type THistoryPage = { nodes: TLinearHistoryEntry[]; pageInfo?: { hasNextPage?: boolean } };
    const data = await this.graphql<{ issue?: { historyFirst?: THistoryPage; historyLast?: THistoryPage } | null }>(
      `query History($id: String!) { issue(id: $id) {
      historyFirst: history(first: ${HISTORY_PAGE_SIZE}) { ${fields} }
      historyLast: history(last: ${HISTORY_PAGE_SIZE}) { ${fields} }
    } }`,
      { id: identifier },
      signal
    );
    if (!data.issue) throw new LinearGraphqlError({ message: "Entity not found: Issue" });

    const first = data.issue.historyFirst?.nodes ?? [];
    const last = data.issue.historyLast?.nodes ?? [];
    const firstIds = new Set(first.map(({ id }) => id));
    const complete = !data.issue.historyFirst?.pageInfo?.hasNextPage || last.some(({ id }) => id && firstIds.has(id));
    if (complete) return { entries: LinearClient.newestFirst([first, last]), complete };

    // Entries between the two pages are missing, so only the newer page is read
    const latest = (nodes: TLinearHistoryEntry[]) =>
      Math.max(0, ...nodes.map(({ createdAt }) => Date.parse(createdAt ?? "") || 0));
    return { entries: LinearClient.newestFirst([latest(first) >= latest(last) ? first : last]), complete };
  }

  async searchIssues({ term, first }: { term: string; first: number }, signal?: AbortSignal) {
    const data = await this.graphql<{
      searchIssues?: { nodes: TLinearIssue[]; pageInfo?: { hasNextPage?: boolean } };
    }>(
      `query Search($term: String!, $first: Int!) {
      searchIssues(term: $term, first: $first) {
        nodes { id identifier url title updatedAt state { name type } team { key name } assignee { name displayName email } }
        pageInfo { hasNextPage }
      }
    }`,
      { term, first },
      signal
    );
    return { issues: data.searchIssues?.nodes ?? [], hasMore: Boolean(data.searchIssues?.pageInfo?.hasNextPage) };
  }

  async findUsersByEmail(email: string, signal?: AbortSignal) {
    const data = await this.graphql<{ users?: { nodes: TLinearUser[] } }>(
      `query Users($email: String!) {
      users(filter: { email: { eqIgnoreCase: $email } }, includeDisabled: true) {
        nodes { id name displayName email active }
      }
    }`,
      { email },
      signal
    );
    return data.users?.nodes ?? [];
  }

  async listTeams({ search, keys }: { search?: string; keys?: string[] } = {}, signal?: AbortSignal) {
    let filter: Record<string, unknown> | null = null;
    if (keys?.length) filter = { key: { in: keys } };
    else if (search) {
      filter = { or: [{ name: { containsIgnoreCase: search } }, { key: { containsIgnoreCase: search } }] };
    }
    return this.listAllPages<TLinearTeam>("teams", "key name", filter, signal);
  }

  async listStatuses(
    { search, teamKeys = [], ids }: { search?: string; teamKeys?: string[]; ids?: string[] },
    signal?: AbortSignal
  ) {
    const filter = ids?.length
      ? { id: { in: ids } }
      : {
          ...LinearClient.nameFilter(search),
          ...(teamKeys.length ? { team: { key: { in: teamKeys.map((key) => key.toUpperCase()) } } } : {})
        };
    const states = await this.listAllPages<TLinearWorkflowState>(
      "workflowStates",
      "id name team { key }",
      Object.keys(filter).length ? filter : null,
      signal
    );
    return states.sort((a, b) => a.name.localeCompare(b.name) || (a.team?.key ?? "").localeCompare(b.team?.key ?? ""));
  }

  async listLabels({ search }: { search?: string } = {}, signal?: AbortSignal) {
    const labels = await this.listAllPages<{ name: string }>(
      "issueLabels",
      "name",
      { ...LinearClient.nameFilter(search), isGroup: { eq: false } },
      signal
    );
    return [...new Set(labels.map(({ name }) => name))].sort((a, b) => a.localeCompare(b));
  }

  async listUsers({ search, emails }: { search?: string; emails?: string[] } = {}, signal?: AbortSignal) {
    let filter: Record<string, unknown> = { app: { eq: false } };
    if (emails?.length) filter = { ...filter, email: { in: emails } };
    else if (search) {
      filter = {
        ...filter,
        or: [
          { name: { containsIgnoreCase: search } },
          { displayName: { containsIgnoreCase: search } },
          { email: { containsIgnoreCase: search } }
        ]
      };
    }
    const users = await this.listAllPages<TLinearUser>("users", "id name displayName email active", filter, signal);
    return users.filter((user): user is TLinearUser & { email: string } => Boolean(user.email));
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>, signal?: AbortSignal) {
    try {
      const { data } = await request.post<{ data?: T; errors?: TLinearGraphqlError[] }>(
        LINEAR_API_URL,
        { query, variables },
        {
          // Personal API keys go in the header as is, without a Bearer prefix
          headers: {
            Authorization: LinearClient.toAuthorizationHeader(this.connection.credentials.apiKey),
            "Content-Type": "application/json"
          },
          timeout: LINEAR_REQUEST_TIMEOUT_MS,
          maxContentLength: LINEAR_MAX_RESPONSE_BYTES,
          signal
        }
      );

      const [firstError] = readLinearGraphqlErrors(data);
      if (firstError) throw new LinearGraphqlError(firstError);
      if (!data?.data) throw new LinearGraphqlError({ message: "Linear returned no data" });
      return data.data;
    } catch (error) {
      // Linear answers most failures with a 400 that carries GraphQL errors
      if (isAxiosError(error)) {
        const [firstError] = readLinearGraphqlErrors(error.response?.data);
        if (firstError) throw new LinearGraphqlError(firstError);
        logger.warn(
          { code: error.code, status: error.response?.status, message: error.message },
          "Linear request failed"
        );
      } else if (!(error instanceof LinearGraphqlError)) {
        logger.warn({ err: error }, "Linear request failed");
      }
      throw error;
    }
  }

  private async listAllPages<T>(
    field: string,
    selection: string,
    filter: Record<string, unknown> | null,
    signal?: AbortSignal
  ) {
    const nodes: T[] = [];
    let after: string | null = null;
    let page = 0;
    let hasNextPage = false;

    do {
      const data: Record<string, { nodes: T[]; pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } }> =
        // eslint-disable-next-line no-await-in-loop
        await this.graphql(
          `query List($first: Int!, $after: String${filter ? `, $filter: ${filterTypeByField[field]}` : ""}) {
          ${field}(first: $first, after: $after${filter ? ", filter: $filter" : ""}) {
            nodes { ${selection} }
            pageInfo { hasNextPage endCursor }
          }
        }`,
          { first: LINEAR_PAGE_SIZE, after, ...(filter ? { filter } : {}) },
          signal
        );

      const connection = data[field];
      nodes.push(...(connection?.nodes ?? []));
      hasNextPage = Boolean(connection?.pageInfo?.hasNextPage);
      after = connection?.pageInfo?.endCursor ?? null;
      page += 1;
    } while (hasNextPage && after && page < LINEAR_MAX_PAGES);

    if (hasNextPage) {
      logger.warn(
        `Linear has more ${field} than Infisical reads for options [limit=${LINEAR_PAGE_SIZE * LINEAR_MAX_PAGES}]`
      );
    }

    return nodes;
  }
}
