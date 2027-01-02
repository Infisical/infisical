import { isDeepStrictEqual } from "node:util";

import { TGitHubDelegationCredential } from "@app/domains/platform/app-connections/ce/module";
import { BadRequestError } from "@app/lib/errors";

import { normalizePathPrefix } from "../agent-vault/agent-vault-path-prefix-schemas";

export const GITHUB_DELEGATION_HOSTS = ["api.github.com", "uploads.github.com", "github.com"] as const;

export const boundedGitHubSessionDeadline = (requestedMs: number | null, maxSeconds: number, now = Date.now()) => {
  if (requestedMs === null) {
    throw new BadRequestError({ message: "GitHub sessions need a finite TTL. Pass a duration such as 15m." });
  }
  return new Date(now + Math.min(requestedMs, maxSeconds * 1000));
};

export const githubServiceDestinationAllowed = (host: string | null | undefined) =>
  GITHUB_DELEGATION_HOSTS.some((allowed) => allowed === host);

export const assertGitHubServiceDestination = (
  host: string | null | undefined,
  { hook, customHeaders, substitutions }: { hook?: boolean; customHeaders?: boolean; substitutions?: boolean }
) => {
  if (!githubServiceDestinationAllowed(host) || hook || customHeaders || substitutions) {
    throw new BadRequestError({
      message: "GitHub credentials require an exact GitHub host and cannot use hooks, custom headers, or substitutions."
    });
  }
};

export const sameGitHubCredential = (left: TGitHubDelegationCredential, right: TGitHubDelegationCredential) => {
  const canonicalize = (credential: TGitHubDelegationCredential) => ({
    connectionId: credential.connectionId,
    ids: [...credential.repositories.ids].sort((a, b) => a - b),
    permissions: credential.permissions
  });
  return isDeepStrictEqual(canonicalize(left), canonicalize(right));
};

export const keepsGitHubScope = (current: TGitHubDelegationCredential, original: TGitHubDelegationCredential) => {
  if (current.connectionId !== original.connectionId) return false;
  if (original.permissions.contents === "write" && current.permissions.contents !== "write") return false;
  const currentIds = new Set(current.repositories.ids);
  return original.repositories.ids.every((id) => currentIds.has(id));
};

type TGitHubHttpPolicy = {
  allowedMethods?: string[] | null;
  allowedPathPrefixes?: string[] | null;
};

export const keepsGitHubHttpPolicy = (current: TGitHubHttpPolicy, original: TGitHubHttpPolicy) => {
  const includesEvery = (
    currentValues: string[] | null | undefined,
    originalValues: string[] | null | undefined,
    covers: (currentValue: string, originalValue: string) => boolean
  ) => {
    if (!currentValues?.length) return true;
    if (!originalValues?.length) return false;
    return originalValues.every((originalValue) =>
      currentValues.some((currentValue) => covers(currentValue, originalValue))
    );
  };

  return (
    includesEvery(current.allowedMethods, original.allowedMethods, (currentMethod, originalMethod) => {
      return currentMethod.toUpperCase() === originalMethod.toUpperCase();
    }) &&
    includesEvery(current.allowedPathPrefixes, original.allowedPathPrefixes, (currentPrefix, originalPrefix) => {
      const parent = normalizePathPrefix(currentPrefix);
      const child = normalizePathPrefix(originalPrefix);
      return child === parent || child.startsWith(`${parent}/`);
    })
  );
};
