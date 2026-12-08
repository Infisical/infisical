import RE2 from "re2";
import { z } from "zod";

import { TGatewaysV2 } from "@app/db/schemas";
import { isVersionNewer, parseSemanticVersion } from "@app/services/update-check/update-check-fns";

// Infisical CLI releases are tagged vX.Y.Z and their downloads are named after X.Y.Z, so nothing else names a
// version a gateway can install. Bounded digits keep the value usable as a path segment on the gateway.
const CLI_RELEASE_VERSION_REGEX = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;
const CLI_RELEASE_TAG_REGEX = /^v(\d{1,4}\.\d{1,4}\.\d{1,6})$/;

export const isGatewayCliReleaseVersion = (value: string) => CLI_RELEASE_VERSION_REGEX.test(value);

export const GatewayCliVersionSchema = z
  .string()
  .trim()
  .max(20)
  .refine(isGatewayCliReleaseVersion, { message: "Must be an Infisical CLI release version, such as 0.45.19" });

export enum GatewayAutoUpdateStatus {
  // Nothing to do: on the target, ahead of a latest-release target, or no target.
  Idle = "idle",
  // Downloading the target, or waiting for active connections to close before restarting into it.
  Pending = "pending",
  // The last attempt at the reported version failed; the gateway still runs its previous version.
  Failed = "failed",
  // The gateway can't update itself: turned off on its host, or a platform it can't update on.
  Disabled = "disabled"
}

export const GatewayAutoUpdateReportSchema = z.object({
  status: z.nativeEnum(GatewayAutoUpdateStatus),
  version: GatewayCliVersionSchema.optional(),
  message: z.string().trim().max(1000).optional()
});

export type TGatewayAutoUpdateReport = z.infer<typeof GatewayAutoUpdateReportSchema>;

export enum GatewayAutoUpdateMode {
  Latest = "latest",
  Pinned = "pinned",
  // No target, so the gateway keeps the version it runs until someone installs another one on its host.
  Manual = "manual"
}

export type TGatewayAutoUpdateSettings = {
  mode: GatewayAutoUpdateMode;
  // Set only with the pinned mode.
  pinnedVersion: string | null;
};

// A mode this release doesn't know, written by a newer one before a rollback, reads as manual so the gateway stays
// where it is.
export const getGatewayAutoUpdateSettings = (
  gateway: Pick<TGatewaysV2, "autoUpdateMode" | "autoUpdatePinnedVersion">
): TGatewayAutoUpdateSettings => {
  const mode = z.nativeEnum(GatewayAutoUpdateMode).safeParse(gateway.autoUpdateMode);
  if (!mode.success) return { mode: GatewayAutoUpdateMode.Manual, pinnedVersion: null };
  if (mode.data !== GatewayAutoUpdateMode.Pinned) return { mode: mode.data, pinnedVersion: null };
  if (!gateway.autoUpdatePinnedVersion) return { mode: GatewayAutoUpdateMode.Manual, pinnedVersion: null };
  return { mode: mode.data, pinnedVersion: gateway.autoUpdatePinnedVersion };
};

export type TGatewayAutoUpdateTarget = {
  targetVersion: string | null;
  // A pinned version is installed even when it is older than what the gateway runs; the latest release only
  // ever moves a gateway forward.
  pinned: boolean;
};

export const resolveGatewayAutoUpdateTarget = ({
  orgAutoUpdateEnabled,
  gateway,
  latestVersion
}: {
  orgAutoUpdateEnabled: boolean;
  gateway: Pick<TGatewaysV2, "autoUpdateMode" | "autoUpdatePinnedVersion">;
  latestVersion: string | null;
}): TGatewayAutoUpdateTarget => {
  const { mode, pinnedVersion } = getGatewayAutoUpdateSettings(gateway);
  if (!orgAutoUpdateEnabled || mode === GatewayAutoUpdateMode.Manual) return { targetVersion: null, pinned: false };
  if (mode === GatewayAutoUpdateMode.Pinned) return { targetVersion: pinnedVersion, pinned: true };
  return { targetVersion: latestVersion, pinned: false };
};

// A message can quote the release mirror's URL, and anyone who can list gateways reads it, so credentials in a URL
// are dropped before it's stored.
const URL_CREDENTIALS_RE2 = new RE2("([a-z][a-z0-9+.-]*://)[^\\s/?#]*@", "gi");

// Written on every heartbeat, nulls included, so a gateway that stops reporting (a downgrade to a CLI without
// auto-update) doesn't keep showing a stale status.
export const getAutoUpdateStatusFields = (report?: TGatewayAutoUpdateReport) => ({
  autoUpdateStatus: report?.status ?? null,
  autoUpdateStatusVersion: report?.version ?? null,
  autoUpdateStatusMessage: report?.message ? report.message.replace(URL_CREDENTIALS_RE2, "$1") : null,
  autoUpdateStatusReportedAt: report ? new Date() : null
});

export const toGatewayAutoUpdateView = ({
  gateway,
  orgAutoUpdateEnabled,
  latestVersion
}: {
  gateway: Pick<
    TGatewaysV2,
    | "autoUpdateMode"
    | "autoUpdatePinnedVersion"
    | "autoUpdateStatus"
    | "autoUpdateStatusVersion"
    | "autoUpdateStatusMessage"
    | "autoUpdateStatusReportedAt"
  >;
  orgAutoUpdateEnabled: boolean;
  latestVersion: string | null;
}) => {
  const { targetVersion } = resolveGatewayAutoUpdateTarget({ orgAutoUpdateEnabled, gateway, latestVersion });
  const parsedStatus = z.nativeEnum(GatewayAutoUpdateStatus).safeParse(gateway.autoUpdateStatus);

  return {
    ...getGatewayAutoUpdateSettings(gateway),
    organizationEnabled: orgAutoUpdateEnabled,
    targetVersion,
    status:
      parsedStatus.success && gateway.autoUpdateStatusReportedAt
        ? {
            state: parsedStatus.data,
            version: gateway.autoUpdateStatusVersion ?? null,
            message: gateway.autoUpdateStatusMessage ?? null,
            reportedAt: gateway.autoUpdateStatusReportedAt
          }
        : null
  };
};

export type TGatewayAutoUpdateView = ReturnType<typeof toGatewayAutoUpdateView>;

type TGithubRelease = {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  published_at?: unknown;
};

// The highest stable release that has been public for at least soakMs. Drafts, prereleases and tags with a suffix
// never qualify.
export const pickGatewayCliRelease = (releases: unknown[], now: Date, soakMs: number) => {
  let best: { version: string; parsed: NonNullable<ReturnType<typeof parseSemanticVersion>> } | null = null;

  for (const entry of releases) {
    if (typeof entry !== "object" || entry === null) continue;
    const release = entry as TGithubRelease;
    if (release.draft === true || release.prerelease === true) continue;
    if (typeof release.tag_name !== "string" || typeof release.published_at !== "string") continue;

    const tagMatch = CLI_RELEASE_TAG_REGEX.exec(release.tag_name);
    const publishedAt = Date.parse(release.published_at);
    if (!tagMatch || Number.isNaN(publishedAt) || now.getTime() - publishedAt < soakMs) continue;

    const parsed = parseSemanticVersion(tagMatch[1]);
    if (parsed && (!best || isVersionNewer(parsed, best.parsed))) best = { version: tagMatch[1], parsed };
  }

  return best?.version ?? null;
};
