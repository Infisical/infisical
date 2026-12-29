import { isAxiosError } from "axios";
import { z } from "zod";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { safeRequest } from "@app/lib/validator";

import { GitHubConnectionMethod } from "../../models/providers/github/github-connection-enums";
import { TGitHubConnection } from "../../models/providers/github/github-connection-types";
import {
  GitHubDelegationCredentialSchema,
  GitHubDelegationPermissionsSchema,
  GitHubRepositoryIdSchema,
  GitHubRepositoryIdsSchema,
  TGitHubDelegationCredential,
  TGitHubDelegationScope
} from "../../models/providers/github/github-delegation-schemas";
import { TGitHubAppCredentialsSource } from "../../services/dependencies";
import { gitHubAppJwtHeaders, requestGitHubInstallationAccessToken, signGitHubAppJwt } from "./client";

const API_URL = "https://api.github.com";
const TIMEOUT_MS = 10_000;
const REPOSITORY_PAGE_SIZE = 100;
const MAX_REPOSITORY_PAGES = 100;
const personalAccount = z.object({
  type: z.literal("User"),
  id: z.number().int().positive().safe(),
  login: z.string().min(1)
});
const installation = z.object({
  account: personalAccount,
  suspended_at: z.null(),
  permissions: z.record(z.string())
});
const repositoryPage = z.object({
  total_count: z.number().int().nonnegative(),
  repositories: z.array(
    z.object({ id: GitHubRepositoryIdSchema, full_name: z.string().min(1), owner: personalAccount })
  )
});
const tokenResponse = z.object({ token: z.string().min(1) });
const scopedToken = tokenResponse.extend({
  expires_at: z.string().datetime(),
  permissions: GitHubDelegationPermissionsSchema,
  repositories: z.array(z.object({ id: GitHubRepositoryIdSchema }))
});

export const revokeGitHubDelegationToken = async (token: string) => {
  try {
    await safeRequest.delete(`${API_URL}/installation/token`, {
      headers: gitHubAppJwtHeaders(token),
      timeout: TIMEOUT_MS
    });
  } catch (error) {
    // A retry can find the token already revoked or expired.
    if (isAxiosError(error) && error.response?.status === 401) return;
    throw new ExternalSystemError({ message: "GitHub installation token revocation failed." });
  }
};

// A transport error can contain both the App authorization header and the minted token.
const githubRequest = async (request: () => Promise<{ data: unknown }>) => {
  try {
    return (await request()).data;
  } catch {
    throw new ExternalSystemError({ message: "GitHub could not complete the installation request." });
  }
};

const readRepositories = async (token: string, accountId: number) => {
  const repositories: TGitHubDelegationScope["repositories"] = [];
  const seen = new Set<number>();
  let total: number | undefined;
  for (let page = 1; page <= MAX_REPOSITORY_PAGES; page += 1) {
    // The next page depends on this page's count and ownership checks.
    // eslint-disable-next-line no-await-in-loop
    const data = await githubRequest(() =>
      safeRequest.get<unknown>(`${API_URL}/installation/repositories?per_page=${REPOSITORY_PAGE_SIZE}&page=${page}`, {
        headers: gitHubAppJwtHeaders(token),
        timeout: TIMEOUT_MS
      })
    );
    const parsed = repositoryPage.safeParse(data);
    if (!parsed.success) throw new ExternalSystemError({ message: "GitHub returned an invalid repository list." });
    if (parsed.data.total_count > MAX_REPOSITORY_PAGES * REPOSITORY_PAGE_SIZE) {
      throw new RuleViolationError({ message: "GitHub installation repository listing limit exceeded." });
    }
    total ??= parsed.data.total_count;
    if (parsed.data.total_count !== total || (!parsed.data.repositories.length && seen.size < total)) {
      throw new RuleViolationError({ message: "GitHub installation repositories changed. Try again." });
    }
    for (const repository of parsed.data.repositories) {
      if (seen.has(repository.id) || repository.owner.id !== accountId) {
        throw new RuleViolationError({ message: "GitHub installation repository ownership could not be verified." });
      }
      seen.add(repository.id);
      repositories.push({ id: repository.id, fullName: repository.full_name });
    }
    if (seen.size === total) return repositories;
    if (seen.size > total) {
      throw new RuleViolationError({ message: "GitHub installation repositories changed. Try again." });
    }
  }
  throw new RuleViolationError({ message: "GitHub installation repository listing limit exceeded." });
};

export const getGitHubDelegationInstallation = async (
  connection: TGitHubConnection,
  { gitHubAppCredentials }: { gitHubAppCredentials: TGitHubAppCredentialsSource }
) => {
  if (connection.method !== GitHubConnectionMethod.App || connection.gatewayId || connection.gatewayPoolId) {
    throw new RuleViolationError({ message: "Select a direct GitHub.com App connection." });
  }
  const { installationId, gitHubAppId } = connection.credentials;
  const app = await gitHubAppCredentials.resolveCredentials({
    gitHubAppId,
    orgId: connection.orgId,
    projectId: connection.projectId ?? null
  });
  if (
    (app.host && app.host !== "github.com") ||
    (app.instanceType ?? connection.credentials.instanceType) === "server" ||
    !/^[1-9][0-9]*$/.test(installationId)
  ) {
    throw new RuleViolationError({ message: "Select a GitHub.com App installation." });
  }
  const jwt = () => signGitHubAppJwt(app.appId, app.privateKey);
  const result = installation.safeParse(
    await githubRequest(() =>
      safeRequest.get<unknown>(`${API_URL}/app/installations/${installationId}`, {
        headers: gitHubAppJwtHeaders(jwt()),
        timeout: TIMEOUT_MS
      })
    )
  );
  if (!result.success) {
    throw new RuleViolationError({ message: "Select an active personal GitHub App installation." });
  }
  const { account, permissions: approvedPermissions } = result.data;

  const mint = (
    data:
      | { permissions: { metadata: "read" } }
      | { repository_ids: number[]; permissions: TGitHubDelegationScope["permissions"] }
  ) =>
    githubRequest(() =>
      requestGitHubInstallationAccessToken<unknown>({
        apiUrl: API_URL,
        installationId,
        appJwt: jwt(),
        send: (config) => safeRequest.request<unknown>({ ...config, data, timeout: TIMEOUT_MS })
      })
    );

  const listRepositories = async () => {
    // A metadata-only token is used for the picker and never reaches the proxy.
    const parsed = tokenResponse.safeParse(await mint({ permissions: { metadata: "read" } }));
    if (!parsed.success) throw new ExternalSystemError({ message: "GitHub returned an invalid inventory token." });
    try {
      return await readRepositories(parsed.data.token, account.id);
    } finally {
      await revokeGitHubDelegationToken(parsed.data.token);
    }
  };

  const assertApprovedPermissions = (permissions: TGitHubDelegationScope["permissions"]) => {
    for (const [permission, level] of Object.entries(permissions)) {
      if (
        approvedPermissions[permission] !== level &&
        !(level === "read" && approvedPermissions[permission] === "write")
      ) {
        throw new RuleViolationError({ message: `GitHub installation has not approved ${permission}: ${level}.` });
      }
    }
  };

  const resolveScope = async (credential: TGitHubDelegationCredential): Promise<TGitHubDelegationScope> => {
    const parsed = GitHubDelegationCredentialSchema.safeParse(credential);
    if (!parsed.success || parsed.data.connectionId !== connection.id) {
      throw new RuleViolationError({ message: "Invalid GitHub delegation scope." });
    }
    const permissions = { ...parsed.data.permissions, metadata: "read" as const };
    assertApprovedPermissions(permissions);
    const ids = new Set(parsed.data.repositories.ids);
    const repositories = (await listRepositories()).filter(({ id }) => ids.has(id));
    if (repositories.length !== ids.size) {
      throw new RuleViolationError({ message: "Select repositories accessible to this personal GitHub installation." });
    }
    return { accountId: account.id, repositories, permissions };
  };

  const issueToken = async (
    scope: TGitHubDelegationScope,
    retainForRevocation: (token: string, expiresAt: Date) => Promise<void>
  ) => {
    const ids = GitHubRepositoryIdsSchema.safeParse(scope.repositories.map(({ id }) => id));
    const permissions = GitHubDelegationPermissionsSchema.safeParse(scope.permissions);
    if (scope.accountId !== account.id || !ids.success || !permissions.success) {
      throw new RuleViolationError({ message: "Invalid GitHub installation token scope." });
    }
    assertApprovedPermissions(permissions.data);
    const data = await mint({ repository_ids: ids.data, permissions: permissions.data });
    const candidate = tokenResponse.safeParse(data);
    if (!candidate.success) throw new ExternalSystemError({ message: "GitHub did not return an installation token." });
    const { token } = candidate.data;
    const issued = scopedToken.safeParse(data);
    // Even a malformed response can contain a live token. Keep it for revocation before checking the scope.
    const expiresAt = issued.success ? new Date(issued.data.expires_at) : new Date(Date.now() + 60 * 60 * 1000);
    try {
      await retainForRevocation(token, expiresAt);
    } catch (error) {
      await revokeGitHubDelegationToken(token);
      throw error;
    }
    if (
      !issued.success ||
      expiresAt.getTime() <= Date.now() ||
      issued.data.repositories.length !== ids.data.length ||
      new Set(issued.data.repositories.map(({ id }) => id)).size !== ids.data.length ||
      !issued.data.repositories.every(({ id }) => ids.data.includes(id)) ||
      issued.data.permissions.contents !== permissions.data.contents
    ) {
      throw new ExternalSystemError({ message: "GitHub installation token did not match the authorized scope." });
    }
    return expiresAt;
  };

  return { account, approvedPermissions, listRepositories, resolveScope, issueToken };
};
