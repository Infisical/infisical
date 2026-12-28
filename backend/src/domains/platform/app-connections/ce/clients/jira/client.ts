import { AxiosError, AxiosRequestConfig, isAxiosError } from "axios";
import RE2 from "re2";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  GatewayProxyProtocol,
  getMissingGatewayMessage,
  TGatewayConnectionService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { request } from "@app/lib/config/request";
import { isBadRequestError, isNotFoundError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { DiscriminativePick } from "@app/lib/types";
import { getSharedHttpsAgent, safeRequest } from "@app/lib/validator/safe-request";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { JiraConnectionMethod } from "../../models/providers/jira/jira-connection-enums";
import {
  TJiraApproval,
  TJiraConnectionConfig,
  TJiraIssue,
  TJiraNamedOption,
  TJiraUser
} from "../../models/providers/jira/jira-connection-types";
import { isJiraNotFoundError, JIRA_REQUEST_TIMEOUT_MS, jiraErrorMessage, logJiraError } from "./errors";

export const JIRA_ISSUE_KEY_REGEX = new RE2("^[A-Z][A-Z0-9_]+-[1-9][0-9]*$");
const JIRA_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const JIRA_PAGE_SIZE = 50;
const JIRA_MAX_PAGES = 10;

type TJiraClientDeps = {
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "runWithPoolFailover">;
  signal?: AbortSignal;
};

type TJiraClientConnection = DiscriminativePick<
  TJiraConnectionConfig,
  "method" | "credentials" | "gatewayId" | "gatewayPoolId"
>;

type TJiraRequest = {
  path: string;
  params?: Record<string, string | number | undefined>;
  headers?: Record<string, string>;
};

export const jiraConnectionOption = () => ({
  name: "Jira" as const,
  app: AppConnectionProvider.Jira as const,
  methods: Object.values(JiraConnectionMethod) as [
    JiraConnectionMethod.ApiToken,
    JiraConnectionMethod.PersonalAccessToken
  ]
});

export class JiraClient {
  constructor(
    private readonly connection: TJiraClientConnection,
    private readonly deps: TJiraClientDeps = {}
  ) {}

  private static isJiraCloud(config: Pick<TJiraConnectionConfig, "method">) {
    return config.method === JiraConnectionMethod.ApiToken;
  }

  // Jira Data Center only serves v2 of the REST API
  private static getJiraRestApiPath(config: Pick<TJiraConnectionConfig, "method">) {
    return JiraClient.isJiraCloud(config) ? "/rest/api/3" : "/rest/api/2";
  }

  private static getJiraAuthorizationHeader(config: TJiraClientConnection) {
    if (config.method === JiraConnectionMethod.ApiToken) {
      const { email, apiToken } = config.credentials;
      return `Basic ${Buffer.from(`${email}:${apiToken}`).toString("base64")}`;
    }

    return `Bearer ${config.credentials.personalAccessToken}`;
  }

  private static getJiraTlsOptions(config: TJiraClientConnection) {
    if (config.method === JiraConnectionMethod.PersonalAccessToken) {
      return {
        ca: config.credentials.sslCertificate,
        rejectUnauthorized: config.credentials.sslRejectUnauthorized ?? true
      };
    }

    return { ca: undefined, rejectUnauthorized: true };
  }

  private static matchesSearch(search: string | undefined, ...values: string[]) {
    if (!search) return true;
    const needle = search.toLowerCase();
    return values.some((value) => value.toLowerCase().includes(needle));
  }

  private static dedupeByName(options: TJiraNamedOption[]) {
    const byName = new Map<string, TJiraNamedOption>();
    options.forEach((option) => {
      const key = option.name.toLowerCase();
      if (!byName.has(key)) byName.set(key, option);
    });
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async request<T>({ path, params, headers: extraHeaders }: TJiraRequest): Promise<T> {
    const config = this.connection;
    const { gatewayConnectionService, gatewayRoutingService, signal } = this.deps;
    const { gatewayId: directGatewayId, gatewayPoolId } = config;

    if (gatewayPoolId && !gatewayRoutingService) {
      throw new RuleViolationError({
        message: "This Jira connection uses a gateway pool, which is not supported on this operation"
      });
    }

    const url = new URL(`${removeTrailingSlash(config.credentials.instanceUrl)}${path}`);
    const headers = {
      Authorization: JiraClient.getJiraAuthorizationHeader(config),
      Accept: "application/json",
      ...extraHeaders
    };
    const { ca, rejectUnauthorized } = JiraClient.getJiraTlsOptions(config);

    const baseRequestConfig: AxiosRequestConfig = {
      method: "GET",
      params,
      timeout: JIRA_REQUEST_TIMEOUT_MS,
      maxContentLength: JIRA_MAX_RESPONSE_BYTES,
      signal
    };

    const requestThroughGateway = async (gatewayId: string) => {
      // a pinned gateway must never fall through to the direct request below
      if (!gatewayConnectionService) {
        throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });
      }

      const [targetHost] = await verifyHostInputValidity({
        host: url.hostname,
        isGateway: true,
        isDynamicSecret: false
      });
      const isHttps = url.protocol === "https:";
      const targetPort = url.port ? Number(url.port) : (isHttps && 443) || 80;

      const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
        gatewayId,
        targetHost,
        targetPort
      });

      if (!platformConnectionDetails) {
        throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });
      }

      const outcome = await gatewayConnectionService.withProxy<{ data: T } | { error: AxiosError }>(
        async (proxyPort) => {
          const proxiedUrl = new URL(url.toString());
          proxiedUrl.host = `localhost:${proxyPort}`;

          try {
            const { data } = await request.request<T>({
              ...baseRequestConfig,
              url: proxiedUrl.toString(),
              headers: { ...headers, Host: url.host },
              maxRedirects: 0,
              ...(isHttps && {
                httpsAgent: getSharedHttpsAgent({ servername: targetHost, ca, rejectUnauthorized })
              })
            });
            return { data };
          } catch (error) {
            // The proxy reduces a thrown error to its message, so Jira's own responses are passed out whole
            if (isAxiosError(error) && error.response) return { error };
            throw error;
          }
        },
        {
          protocol: GatewayProxyProtocol.Tcp,
          ...platformConnectionDetails
        }
      );

      if ("error" in outcome) throw outcome.error;
      return outcome.data;
    };

    if (gatewayPoolId && gatewayRoutingService) {
      const { result } = await gatewayRoutingService.runWithPoolFailover(
        { poolId: gatewayPoolId, gatewayId: directGatewayId },
        requestThroughGateway
      );
      return result;
    }

    if (directGatewayId) return requestThroughGateway(directGatewayId);

    const { data } = await safeRequest.request<T>({
      ...baseRequestConfig,
      url: url.toString(),
      headers,
      ca,
      rejectUnauthorized
    });

    return data;
  }

  async validateCredentials() {
    const config = this.connection as TJiraConnectionConfig;
    let myself: TJiraUser | undefined;

    try {
      myself = await this.request<TJiraUser>({ path: `${JiraClient.getJiraRestApiPath(config)}/myself` });
    } catch (error) {
      if (isNotFoundError(error) || error instanceof EntityNotFoundError) throw error;

      logJiraError(error, "validate-credentials");

      // A failure past the gateway arrives as a bare message, such as "socket hang up"
      if (isBadRequestError(error)) {
        throw new RuleViolationError({
          message: `Unable to validate connection: ${config.gatewayId ? "couldn't reach Jira through the gateway: " : ""}${error.message}`
        });
      }

      if (isJiraNotFoundError(error)) {
        throw new RuleViolationError({
          message: `Unable to validate connection: Jira returned 404. Verify the instance URL points to your Jira site, and use ${
            JiraClient.isJiraCloud(config)
              ? "a personal access token for Jira Data Center"
              : "an API token for Jira Cloud"
          } if that is what you are connecting to.`
        });
      }

      if (isAxiosError(error) && error.response?.status === 401) {
        throw new RuleViolationError({
          message: JiraClient.isJiraCloud(config)
            ? "Unable to validate connection: Jira rejected the email and API token. Check both, and use a personal access token instead if this is Jira Data Center."
            : "Unable to validate connection: Jira rejected the personal access token. Check that it hasn't expired or been revoked."
        });
      }

      throw new RuleViolationError({ message: `Unable to validate connection: ${jiraErrorMessage(error)}` });
    }

    if (!myself || typeof myself !== "object" || !(myself.accountId || myself.key || myself.name)) {
      throw new RuleViolationError({
        message:
          "Unable to validate connection: the instance URL did not return a Jira user. Verify it points to your Jira site."
      });
    }

    return config.credentials;
  }

  async getIssue(issueKey: string, fields: string[]) {
    return this.request<TJiraIssue>({
      path: `${JiraClient.getJiraRestApiPath(this.connection)}/issue/${encodeURIComponent(issueKey)}`,
      params: { fields: fields.join(",") }
    });
  }

  async listProjects({ search }: { search?: string }): Promise<{ key: string; name: string }[]> {
    const config = this.connection;

    if (!JiraClient.isJiraCloud(config)) {
      // Data Center returns every visible project in one response
      const projects = await this.request<{ key: string; name: string }[]>({
        path: `${JiraClient.getJiraRestApiPath(config)}/project`
      });
      return (Array.isArray(projects) ? projects : [])
        .filter((project) => JiraClient.matchesSearch(search, project.key, project.name))
        .map(({ key, name }) => ({ key, name }));
    }

    const projects: { key: string; name: string }[] = [];
    let startAt = 0;
    let isLast = false;
    let page = 0;

    while (!isLast && page < JIRA_MAX_PAGES) {
      // eslint-disable-next-line no-await-in-loop
      const data = await this.request<{ values?: { key: string; name: string }[]; isLast?: boolean }>({
        path: `${JiraClient.getJiraRestApiPath(config)}/project/search`,
        params: { query: search || undefined, startAt, maxResults: JIRA_PAGE_SIZE, orderBy: "key" }
      });
      const values = data?.values ?? [];
      projects.push(...values.map(({ key, name }) => ({ key, name })));
      isLast = data?.isLast ?? values.length < JIRA_PAGE_SIZE;
      startAt += values.length;
      page += 1;
    }

    if (!isLast) {
      logger.warn(`listJiraProjects: stopped after ${JIRA_MAX_PAGES} pages [projects=${projects.length}]`);
    }

    return projects;
  }

  async listStatuses({ projectKeys }: { projectKeys: string[] }): Promise<TJiraNamedOption[]> {
    const apiPath = JiraClient.getJiraRestApiPath(this.connection);

    if (!projectKeys.length) {
      const statuses = await this.request<TJiraNamedOption[]>({ path: `${apiPath}/status` });
      return JiraClient.dedupeByName(Array.isArray(statuses) ? statuses : []);
    }

    const perProject = await Promise.all(
      projectKeys.map((projectKey) =>
        this.request<{ statuses?: TJiraNamedOption[] }[]>({
          path: `${apiPath}/project/${encodeURIComponent(projectKey)}/statuses`
        })
      )
    );

    return JiraClient.dedupeByName(
      perProject.flatMap((issueTypes) => (Array.isArray(issueTypes) ? issueTypes : [])).flatMap((t) => t.statuses ?? [])
    );
  }

  async listIssueTypes({ projectKeys }: { projectKeys: string[] }): Promise<TJiraNamedOption[]> {
    const apiPath = JiraClient.getJiraRestApiPath(this.connection);

    if (!projectKeys.length) {
      const issueTypes = await this.request<TJiraNamedOption[]>({ path: `${apiPath}/issuetype` });
      return JiraClient.dedupeByName(Array.isArray(issueTypes) ? issueTypes : []);
    }

    const projects = await Promise.all(
      projectKeys.map((projectKey) =>
        this.request<{ issueTypes?: TJiraNamedOption[] }>({
          path: `${apiPath}/project/${encodeURIComponent(projectKey)}`
        })
      )
    );

    return JiraClient.dedupeByName(projects.flatMap((project) => project?.issueTypes ?? []));
  }

  async searchLabels({ search }: { search?: string }): Promise<string[]> {
    const data = await this.request<{ results?: { value?: string }[] }>({
      path: `${JiraClient.getJiraRestApiPath(this.connection)}/jql/autocompletedata/suggestions`,
      params: { fieldName: "labels", fieldValue: search ?? "" }
    });

    return [
      ...new Set((data?.results ?? []).map((result) => result.value).filter((value): value is string => !!value))
    ];
  }

  async findUsersByEmail(email: string): Promise<TJiraUser[]> {
    const config = this.connection;
    const users = await this.request<TJiraUser[]>({
      path: `${JiraClient.getJiraRestApiPath(config)}/user/search`,
      // Cloud matches query against display names and emails; Data Center matches username against both
      params: JiraClient.isJiraCloud(config) ? { query: email, maxResults: 20 } : { username: email, maxResults: 20 }
    });

    return Array.isArray(users) ? users : [];
  }

  async searchIssues({
    jql,
    fields,
    maxResults
  }: {
    jql: string;
    fields: string[];
    maxResults: number;
  }): Promise<{ issues: TJiraIssue[]; hasMore: boolean }> {
    if (JiraClient.isJiraCloud(this.connection)) {
      const data = await this.request<{ issues?: TJiraIssue[]; isLast?: boolean; nextPageToken?: string }>({
        path: "/rest/api/3/search/jql",
        params: { jql, maxResults, fields: fields.join(",") }
      });
      if (!Array.isArray(data?.issues))
        throw new RuleViolationError({ message: "Jira returned an unexpected search response" });
      return { issues: data.issues, hasMore: Boolean(data.nextPageToken) && data.isLast !== true };
    }

    const data = await this.request<{ issues?: TJiraIssue[]; total?: number }>({
      path: "/rest/api/2/search",
      params: { jql, maxResults, fields: fields.join(",") }
    });
    if (!Array.isArray(data?.issues))
      throw new RuleViolationError({ message: "Jira returned an unexpected search response" });
    return { issues: data.issues, hasMore: (data.total ?? 0) > data.issues.length };
  }

  // Jira Service Management approvals, which only an approver can decide, unlike an issue's status
  async listIssueApprovals(issueKey: string): Promise<TJiraApproval[]> {
    const approvals: TJiraApproval[] = [];
    let start = 0;
    let isLastPage = false;
    let page = 0;

    while (!isLastPage && page < JIRA_MAX_PAGES) {
      // eslint-disable-next-line no-await-in-loop
      const data = await this.request<{ values?: TJiraApproval[]; isLastPage?: boolean }>({
        path: `/rest/servicedeskapi/request/${encodeURIComponent(issueKey)}/approval`,
        params: { start, limit: JIRA_PAGE_SIZE },
        // Data Center rejects this experimental endpoint without the opt-in header
        headers: { "X-ExperimentalApi": "opt-in" }
      });
      const values = data?.values ?? [];
      approvals.push(...values);
      isLastPage = data?.isLastPage ?? values.length < JIRA_PAGE_SIZE;
      start += values.length;
      page += 1;
    }

    // The newest decision could be on a page that wasn't read
    if (!isLastPage) {
      throw new RuleViolationError({ message: `${issueKey} has more Jira approvals than Infisical can read` });
    }

    return approvals;
  }
}
