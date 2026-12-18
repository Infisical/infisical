import type { TActorOrg } from "@app/domains/lib/actor-context";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { BadRequestError } from "@app/lib/errors";
import { getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";

import { TPamAccountDetail } from "../pam-account/pam-account-dal";
import { TPamSessionDALFactory } from "../pam-session/pam-session-dal";
import { isExternalRecordingBackend } from "./pam-recording-backends";
import { TPamSessionEventChunkDALFactory } from "./pam-recording-chunk-dal";
import { getRecordingLocation, getTemplateRecordingBackend } from "./pam-recording-config-fns";

const BYTES_PER_GB = 1_000_000_000;

type TRecordingAccount = Pick<
  TPamAccountDetail,
  "templateSettings" | "settingsOverrides" | "recordingConnectionId" | "templateRecordingConnectionId"
>;

// Mirrors the chunk upload fallback: anything short of a complete external location records into Postgres.
export const recordsToPostgres = (account: TRecordingAccount) => {
  const backend = getTemplateRecordingBackend(account.templateSettings);
  if (!isExternalRecordingBackend(backend)) return true;
  const connectionId = account.recordingConnectionId ?? account.templateRecordingConnectionId;
  return !connectionId || !getRecordingLocation(backend, account.settingsOverrides, account.templateSettings);
};

// Checked only at session start: a running session must never be cut short.
export const assertPostgresRecordingQuota = async (
  {
    licenseService,
    pamSessionEventChunkDAL,
    pamSessionDAL,
    keyStore
  }: {
    licenseService: Pick<TLicenseService, "getPlan">;
    pamSessionEventChunkDAL: Pick<TPamSessionEventChunkDALFactory, "sumPostgresBytesInOrgTree">;
    pamSessionDAL: Pick<TPamSessionDALFactory, "countLivePostgresRecordingInOrgTree">;
    keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
  },
  account: TRecordingAccount,
  org: Pick<TActorOrg, "id" | "rootOrgId">
) => {
  if (!recordsToPostgres(account)) return;

  const resourceLimits = await getResourceLimits(licenseService, org.id);

  // Bounds how far sessions started under the storage quota can overshoot it together.
  const maxLive = resourceLimits.max(ResourceLimit.PamActivePostgresRecordingSessionsPerOrg);
  if (maxLive !== null) {
    if ((await pamSessionDAL.countLivePostgresRecordingInOrgTree(org.rootOrgId)) >= maxLive) {
      throw new BadRequestError({
        name: "ResourceLimitExceeded",
        details: { limit: ResourceLimit.PamActivePostgresRecordingSessionsPerOrg, max: maxLive },
        message: `Your organization already has the maximum of ${maxLive} sessions recording to Infisical at the same time. Wait for one to end, or ask a PAM admin to set an external recording storage location (AWS S3 or Azure Blob Storage) on this account's template.`
      });
    }
  }

  const capGb = resourceLimits.max(ResourceLimit.PamPostgresRecordingStorageGbPerOrg);
  if (capGb === null) return;

  // Cached briefly: the sum spans every chunk the org tree stored, and a session start can be retried freely.
  const cacheKey = KeyStorePrefixes.PamPostgresRecordingBytesByOrg(org.rootOrgId);
  const cached = await keyStore.getItem(cacheKey);
  const usedBytes =
    cached !== null ? Number(cached) : await pamSessionEventChunkDAL.sumPostgresBytesInOrgTree(org.rootOrgId);
  if (cached === null) {
    await keyStore.setItemWithExpiry(cacheKey, KeyStoreTtls.PamPostgresRecordingOrgBytesInSeconds, usedBytes);
  }
  if (usedBytes >= capGb * BYTES_PER_GB) {
    throw new BadRequestError({
      name: "ResourceLimitExceeded",
      details: { limit: ResourceLimit.PamPostgresRecordingStorageGbPerOrg, max: capGb },
      message: `Your organization has used all ${capGb} GB of session recording storage included with Infisical. To start new sessions on this account, a PAM admin must set an external recording storage location (AWS S3 or Azure Blob Storage) on its template.`
    });
  }
};
