import type { TActorOrg } from "@app/domains/lib/actor-context";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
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
    pamSessionDAL
  }: {
    licenseService: Pick<TLicenseService, "getPlan">;
    pamSessionEventChunkDAL: Pick<TPamSessionEventChunkDALFactory, "sumPostgresBytesInOrgTree">;
    pamSessionDAL: Pick<TPamSessionDALFactory, "countLivePostgresRecordingInOrgTree">;
  },
  account: TRecordingAccount,
  org: Pick<TActorOrg, "id" | "rootOrgId">
) => {
  if (!recordsToPostgres(account)) return;

  const resourceLimits = await getResourceLimits(licenseService, org.id);

  // Bounds how far sessions started under the storage quota can overshoot it together.
  if (resourceLimits.max(ResourceLimit.PamActivePostgresRecordingSessionsPerOrg) !== null) {
    resourceLimits.assertWithin({
      limit: ResourceLimit.PamActivePostgresRecordingSessionsPerOrg,
      used: await pamSessionDAL.countLivePostgresRecordingInOrgTree(org.rootOrgId),
      describe: (max) =>
        `Your organization already has the maximum of ${max} sessions recording to Infisical at the same time. Wait for one to end, or ask a PAM admin to set an external recording storage location (AWS S3 or Azure Blob Storage) on this account's template.`
    });
  }

  const capGb = resourceLimits.max(ResourceLimit.PamPostgresRecordingStorageGbPerOrg);
  if (capGb === null) return;

  const usedBytes = await pamSessionEventChunkDAL.sumPostgresBytesInOrgTree(org.rootOrgId);
  if (usedBytes >= capGb * BYTES_PER_GB) {
    throw new BadRequestError({
      name: "ResourceLimitExceeded",
      details: { limit: ResourceLimit.PamPostgresRecordingStorageGbPerOrg, max: capGb, usedBytes },
      message: `Your organization has used all ${capGb} GB of session recording storage included with Infisical. To start new sessions on this account, a PAM admin must set an external recording storage location (AWS S3 or Azure Blob Storage) on its template.`
    });
  }
};
