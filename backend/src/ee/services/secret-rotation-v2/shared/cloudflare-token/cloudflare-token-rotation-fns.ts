import { AxiosError } from "axios";

import { CloudflareClient, cloudflareErrorMessage } from "@app/domains/platform/app-connections/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";

import { CLOUDFLARE_TOKEN_MIN_TTL_DAYS } from "./cloudflare-token-rotation-constants";
import {
  TCloudflareTokenCondition,
  TCloudflareTokenCredentials,
  TCloudflareTokenPolicyInput,
  TCloudflareTokenRestrictions
} from "./cloudflare-token-rotation-types";

const cloudflareClientFor = (accountId: string, apiToken: string) =>
  new CloudflareClient({ credentials: { accountId, apiToken } });

const getCloudflareTokenExpiresOn = (rotationInterval: number) => {
  const days = Math.max(rotationInterval * 2 + 1, CLOUDFLARE_TOKEN_MIN_TTL_DAYS);

  const expiresOn = new Date();
  expiresOn.setUTCDate(expiresOn.getUTCDate() + days);
  expiresOn.setUTCMilliseconds(0);

  // Cloudflare expects RFC 3339 without fractional seconds
  return expiresOn.toISOString().replace(/\.\d{3}Z$/, "Z");
};

// an empty `in` list would deny every request, so we omit either side rather than sending []
const buildCloudflareTokenCondition = ({
  allowedIps,
  disallowedIps
}: TCloudflareTokenRestrictions): TCloudflareTokenCondition | undefined => {
  if (!allowedIps?.length && !disallowedIps?.length) return undefined;

  return {
    "request.ip": {
      ...(allowedIps?.length ? { in: allowedIps } : {}),
      ...(disallowedIps?.length ? { not_in: disallowedIps } : {})
    }
  };
};

export const createCloudflareToken = async ({
  accountId,
  connectionApiToken,
  name,
  policies,
  rotationInterval,
  allowedIps,
  disallowedIps
}: {
  accountId: string;
  /** the app connection's token, which is what authorizes the create call */
  connectionApiToken: string;
  /** the user-supplied base name; a timestamp is appended so each rotated token is distinct */
  name: string;
  policies: TCloudflareTokenPolicyInput[];
  rotationInterval: number;
} & TCloudflareTokenRestrictions): Promise<TCloudflareTokenCredentials> => {
  try {
    const data = await cloudflareClientFor(accountId, connectionApiToken).createToken({
      name: `${name}-${Date.now()}`,
      policies: policies.map((policy) => ({
        effect: policy.effect,
        resources: policy.resources,
        permission_groups: policy.permissionGroupIds.map((id) => ({ id }))
      })),
      expires_on: getCloudflareTokenExpiresOn(rotationInterval),
      condition: buildCloudflareTokenCondition({ allowedIps, disallowedIps })
    });

    if (!data?.result?.id || !data?.result?.value) {
      throw new BadRequestError({
        message: "Cloudflare API token response missing 'result.id' or 'result.value'"
      });
    }

    return { tokenId: data.result.id, tokenValue: data.result.value };
  } catch (error: unknown) {
    if (isBadRequestError(error)) throw error;

    throw new BadRequestError({
      message: `Failed to create Cloudflare API token: ${cloudflareErrorMessage(error)}`
    });
  }
};

export const deleteCloudflareToken = async ({
  accountId,
  connectionApiToken,
  tokenId
}: {
  accountId: string;
  connectionApiToken: string;
  tokenId: string;
}) => {
  try {
    await cloudflareClientFor(accountId, connectionApiToken).deleteToken(tokenId);
  } catch (error: unknown) {
    // 404 means the token is already gone, which is the desired end state of revocation
    if (error instanceof AxiosError && error.response?.status === 404) return;

    logger.error(error, `Failed to delete Cloudflare API token ${tokenId}: ${cloudflareErrorMessage(error)}`);

    throw new BadRequestError({
      message: `Failed to delete Cloudflare API token ${tokenId}: ${cloudflareErrorMessage(error)}`
    });
  }
};

/**
 * Revokes every listed token. Each deletion is attempted even when others fail, but if any token
 * could not be revoked, an error is thrown so the caller knows the token is still active — a silent
 * failure would let the user believe a live token had been revoked.
 */
export const revokeCloudflareTokens = async ({
  accountId,
  connectionApiToken,
  tokenIds
}: {
  accountId: string;
  connectionApiToken: string;
  tokenIds: string[];
  /** identifies the caller in the log line, e.g. `cloudflareApiTokenRotation: ... [rotationId=...]` */
  logPrefix: string;
}) => {
  await Promise.all(tokenIds.map((tokenId) => deleteCloudflareToken({ accountId, connectionApiToken, tokenId })));
};

/**
 * Verifies a generated token by introspecting it with itself as the bearer — the connection's token
 * cannot tell us whether the generated one is still active.
 */
export const verifyCloudflareToken = async ({ accountId, tokenValue }: { accountId: string; tokenValue: string }) => {
  try {
    const data = await cloudflareClientFor(accountId, tokenValue).verifyToken();

    if (!data.success || data.result?.status !== "active") {
      throw new BadRequestError({
        message: `Cloudflare API token verification failed: token status is ${data.result?.status ?? "unknown"}`
      });
    }
  } catch (error: unknown) {
    if (isBadRequestError(error)) throw error;

    throw new BadRequestError({
      message: `Cloudflare API token verification failed: ${cloudflareErrorMessage(error)}`
    });
  }
};
