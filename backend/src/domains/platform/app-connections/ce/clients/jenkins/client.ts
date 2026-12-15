import { AxiosRequestConfig, isAxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { logger, sanitizeUrlForLog } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { JenkinsConnectionMethod } from "../../models/providers/jenkins/jenkins-connection-enums";
import { TJenkinsFolder, TJenkinsRequestConfig } from "../../models/providers/jenkins/jenkins-connection-types";
import { gatewayHttpRequest, resolveRequestGatewayId, TGatewayRequestDeps } from "../shared-gateway/gateway-request";
import { jenkinsErrorMessage } from "./errors";

type TJenkinsRequest = {
  method: "GET" | "POST" | "DELETE";
  path: string;
  data?: string;
  params?: Record<string, string>;
};

type TJenkinsItemResponse = {
  name: string;
  fullName?: string;
  jobs?: TJenkinsItemResponse[];
};

const JENKINS_REQUEST_TIMEOUT_MS = 30_000;
const JENKINS_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const JENKINS_MAX_FOLDER_DEPTH = 10;
const JENKINS_PAGE_SIZE = 100;
const JENKINS_MAX_PAGES = 100;

export const jenkinsConnectionOption = () => ({
  name: "Jenkins" as const,
  app: AppConnectionProvider.Jenkins as const,
  methods: Object.values(JenkinsConnectionMethod) as [JenkinsConnectionMethod.ApiToken]
});

const toLoggableError = (error: unknown) => {
  if (isAxiosError(error)) {
    return {
      name: error.name,
      code: error.code,
      status: error.response?.status,
      message: error.message,
      url: error.config?.url ? sanitizeUrlForLog(error.config.url) : undefined,
      stack: error.stack
    };
  }

  if (error instanceof Error) return { name: error.name, message: error.message, stack: error.stack };

  return { message: String(error) };
};

// The tree parameter cannot recurse, so each level is spelled out. The innermost level asks only for
// names, which shows whether a folder at the depth limit has anything below it.
const getFolderTreeQuery = (depth: number): string =>
  depth === 0 ? "jobs[name]" : `jobs[name,fullName,${getFolderTreeQuery(depth - 1)}]`;

/** Talks to a Jenkins server with one connection's username and API token, directly or through its gateway. */
export class JenkinsClient {
  constructor(
    private readonly connection: TJenkinsRequestConfig & { id?: string },
    private readonly deps: TGatewayRequestDeps = {}
  ) {}

  resolveInstanceUrl() {
    return removeTrailingSlash(this.connection.credentials.instanceUrl);
  }

  async request<T>({ method, path, data, params }: TJenkinsRequest): Promise<T> {
    const { credentials, gatewayId: directGatewayId, gatewayPoolId } = this.connection;
    const { gatewayConnectionService, gatewayRoutingService } = this.deps;

    const gatewayId = await resolveRequestGatewayId(
      "Jenkins",
      { gatewayId: directGatewayId, gatewayPoolId },
      { gatewayConnectionService, gatewayRoutingService }
    );

    const url = new URL(`${this.resolveInstanceUrl()}${path}`);
    // An API token authenticates through the Basic header, which also exempts the request from
    // Jenkins' CSRF crumb check, so no crumb or session cookie is needed for writes. Credential listings
    // return each type's localized display name, so responses are pinned to English.
    const headers = {
      Authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.apiToken}`).toString("base64")}`,
      Accept: "application/json",
      "Accept-Language": "en",
      ...(data !== undefined && { "Content-Type": "application/xml; charset=utf-8" })
    };

    const baseRequestConfig: AxiosRequestConfig = {
      method,
      params,
      ...(data !== undefined && { data }),
      timeout: JENKINS_REQUEST_TIMEOUT_MS,
      maxContentLength: JENKINS_MAX_RESPONSE_BYTES,
      maxBodyLength: JENKINS_MAX_RESPONSE_BYTES
    };

    return gatewayHttpRequest<T>(
      {
        providerName: "Jenkins",
        gatewayId,
        url,
        config: { ...baseRequestConfig, headers }
      },
      gatewayConnectionService
    );
  }

  // Jenkins returns a whole list unless the tree query asks for a range, and reports no total or next page, so
  // a page shorter than the range is the only sign that the list has ended
  async paginate<T>({ path, field, tree }: { path: string; field: string; tree: string }): Promise<T[]> {
    const items: T[] = [];

    for (let page = 0; page < JENKINS_MAX_PAGES; page += 1) {
      const offset = page * JENKINS_PAGE_SIZE;
      // eslint-disable-next-line no-await-in-loop
      const response = await this.request<Partial<Record<string, T[]>>>({
        method: "GET",
        path,
        params: { tree: `${tree}{${offset},${offset + JENKINS_PAGE_SIZE}}` }
      });
      const pageItems = response[field] ?? [];
      items.push(...pageItems);

      if (pageItems.length < JENKINS_PAGE_SIZE) return items;
    }

    // Returning here would hand callers a partial list, and a sync would then skip the credentials past the cap
    // when it deletes or removes secrets
    throw new RuleViolationError({
      message: `Jenkins returned more than ${JENKINS_MAX_PAGES * JENKINS_PAGE_SIZE} items, which exceeds the ${JENKINS_MAX_PAGES} page listing cap. Refusing to continue with an incomplete list.`
    });
  }

  async validateCredentials() {
    let user: { id?: string } | undefined;

    try {
      // /me needs an authenticated user with Overall/Read, unlike /whoAmI, which answers anonymous requests. A POST
      // is refused without a CSRF crumb unless it is authenticated with an API token, so a password fails here
      // rather than on the first sync.
      user = await this.request<{ id?: string }>({ method: "POST", path: "/me/api/json", params: { tree: "id" } });
    } catch (error) {
      if (isBadRequestError(error)) throw error;

      logger.error(toLoggableError(error), "Failed to validate Jenkins connection credentials");
      throw new RuleViolationError({
        message: `Unable to validate Jenkins connection: ${
          isAxiosError(error) && error.response?.status === 403
            ? "Jenkins refused the request. Use an API token, not the user's password, and check that the user has Overall/Read"
            : jenkinsErrorMessage(error, "verify the instance URL, username and API token")
        }`
      });
    }

    if (!user?.id) {
      throw new RuleViolationError({
        message:
          "Unable to validate Jenkins connection: the instance URL did not respond like a Jenkins server. Check the URL, including any context path such as /jenkins"
      });
    }

    return this.connection.credentials;
  }

  async listFolders(): Promise<TJenkinsFolder[]> {
    let rootItems: TJenkinsItemResponse[];

    try {
      rootItems = await this.paginate<TJenkinsItemResponse>({
        path: "/api/json",
        field: "jobs",
        tree: getFolderTreeQuery(JENKINS_MAX_FOLDER_DEPTH)
      });
    } catch (error) {
      if (isBadRequestError(error)) throw error;

      logger.error(toLoggableError(error), `Failed to list Jenkins folders [appConnectionId=${this.connection.id}]`);
      throw new RuleViolationError({
        message: `Failed to list Jenkins folders: ${jenkinsErrorMessage(error, "verify the instance URL, username and API token")}`
      });
    }

    const folders: TJenkinsFolder[] = [];
    let isTruncated = false;

    // Folders, organization folders and multibranch projects all expose their children as `jobs` and
    // each has its own credential store, while plain jobs have no `jobs` field at all.
    const collectFolders = (items: TJenkinsItemResponse[] = [], depth = 1) => {
      items.forEach((item) => {
        if (!Array.isArray(item.jobs) || !item.fullName) return;

        folders.push({ fullName: item.fullName });

        if (depth === JENKINS_MAX_FOLDER_DEPTH) {
          if (item.jobs.length) isTruncated = true;
          return;
        }

        collectFolders(item.jobs, depth + 1);
      });
    };

    collectFolders(rootItems);

    if (isTruncated) {
      logger.warn(
        `Jenkins folders nested deeper than ${JENKINS_MAX_FOLDER_DEPTH} levels were not listed [appConnectionId=${this.connection.id}]`
      );
    }

    return folders.sort((a, b) => a.fullName.localeCompare(b.fullName));
  }
}
