import RE2 from "re2";

import {
  PAM_DEVICE_POSTURE_CHECK_LABELS,
  PAM_DEVICE_POSTURE_PROVIDER_NAMES,
  PamDevicePostureCheck,
  PamDevicePostureProvider
} from "./pam-device-posture-enums";
import {
  TPamDevicePostureCheckResult,
  TPamDevicePosturePolicy,
  TPamSentinelOnePostureProvider
} from "./pam-device-posture-schemas";

export type TSentinelOneDeviceFacts = {
  found: boolean;
  serial: string;
  model: string | null;
  platform: string | null;
  osName: string | null;
  osVersion: string | null;
  active: boolean | null;
  infected: boolean | null;
  activeThreats: number | null;
  operationalState: string | null;
  encrypted: boolean | null;
  lastCheckInAt: string | null;
};

// Facts per connection, or the reason the provider couldn't be read
export type TDevicePostureFacts = Record<string, { facts: TSentinelOneDeviceFacts } | { error: string }>;

const FULLY_ENABLED_OPERATIONAL_STATE = "na";
const LEADING_VERSION = new RE2("^\\d+(\\.\\d+)*");
const WINDOWS_KERNEL_PREFIX = "10.0";

const toPlatform = (osType: string | null) => {
  const value = osType?.toLowerCase() ?? null;
  if (value === "windows" || value === "windows_legacy") return "windows";
  if (value === "macos" || value === "linux") return value;
  return null;
};

// SentinelOne reports Windows by build number alone, which the 10.0.x minimums are written against
const toOsVersion = (platform: string | null, osRevision: string | null) => {
  const version = osRevision ? (LEADING_VERSION.exec(osRevision.trim())?.[0] ?? null) : null;
  if (version && platform === "windows" && !version.includes(".")) return `${WINDOWS_KERNEL_PREFIX}.${version}`;
  return version;
};

export const toSentinelOneDeviceFacts = ({
  serial,
  agent
}: {
  serial: string;
  agent: {
    modelName: string | null;
    osType: string | null;
    osName: string | null;
    osRevision: string | null;
    isActive: boolean | null;
    infected: boolean | null;
    activeThreats: number | null;
    operationalState: string | null;
    encryptedApplications: boolean | null;
    lastActiveDate: string | null;
  } | null;
}): TSentinelOneDeviceFacts => {
  if (!agent) {
    return {
      found: false,
      serial,
      model: null,
      platform: null,
      osName: null,
      osVersion: null,
      active: null,
      infected: null,
      activeThreats: null,
      operationalState: null,
      encrypted: null,
      lastCheckInAt: null
    };
  }

  const platform = toPlatform(agent.osType);
  return {
    found: true,
    serial,
    model: agent.modelName,
    platform,
    osName: agent.osName,
    osVersion: toOsVersion(platform, agent.osRevision),
    active: agent.isActive,
    infected: agent.infected,
    activeThreats: agent.activeThreats,
    operationalState: agent.operationalState,
    encrypted: agent.encryptedApplications,
    lastCheckInAt: agent.lastActiveDate
  };
};

export const compareVersions = (a: string, b: string) => {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"} ago`;

const formatAgo = (hours: number) => {
  if (hours < 1) return plural(Math.max(1, Math.round(hours * 60)), "minute");
  if (hours < 48) return plural(Math.round(hours), "hour");
  return plural(Math.round(hours / 24), "day");
};

const encryptionName = (platform: string | null) => {
  if (platform === "macos") return "FileVault";
  if (platform === "windows") return "BitLocker";
  return "Disk encryption";
};

const check = (
  provider: PamDevicePostureProvider,
  id: PamDevicePostureCheck,
  passed: boolean,
  detail: string
): TPamDevicePostureCheckResult => ({
  provider: PAM_DEVICE_POSTURE_PROVIDER_NAMES[provider],
  check: id,
  label: PAM_DEVICE_POSTURE_CHECK_LABELS[id],
  passed,
  detail
});

const protectedDeviceCheck = (facts: TSentinelOneDeviceFacts) => {
  const result = (passed: boolean, detail: string) =>
    check(PamDevicePostureProvider.SentinelOne, PamDevicePostureCheck.ProtectedDevice, passed, detail);

  if (!facts.found) return result(false, `Serial ${facts.serial} has no SentinelOne agent.`);
  if (facts.active !== true) return result(false, "The SentinelOne agent isn't active on this device.");
  if (facts.infected !== false) {
    return result(
      false,
      facts.infected
        ? "SentinelOne reports this device as infected."
        : "SentinelOne doesn't report whether this device is infected."
    );
  }
  if (facts.activeThreats === null) return result(false, "SentinelOne doesn't report this device's active threats.");
  if (facts.activeThreats > 0) {
    return result(
      false,
      `SentinelOne reports ${facts.activeThreats} active threat${facts.activeThreats === 1 ? "" : "s"}.`
    );
  }
  if (!facts.operationalState) return result(false, "SentinelOne doesn't report whether protection is on.");
  if (facts.operationalState.toLowerCase() !== FULLY_ENABLED_OPERATIONAL_STATE) {
    return result(false, `SentinelOne protection is ${facts.operationalState.toLowerCase().replaceAll("_", " ")}.`);
  }
  return result(true, "SentinelOne is active and protecting this device, with no threats.");
};

export const evaluateSentinelOneChecks = (
  config: TPamSentinelOnePostureProvider,
  facts: TSentinelOneDeviceFacts,
  now = new Date()
): TPamDevicePostureCheckResult[] => {
  const baseline = protectedDeviceCheck(facts);
  if (!baseline.passed) return [baseline];

  const provider = PamDevicePostureProvider.SentinelOne;
  const results = [baseline];
  const { checks } = config;

  if (checks[PamDevicePostureCheck.DiskEncrypted]) {
    const name = encryptionName(facts.platform);
    let detail = `${name} is off.`;
    if (facts.encrypted) detail = `${name} is on.`;
    else if (facts.encrypted === null) detail = "SentinelOne doesn't report disk encryption for this device.";
    results.push(check(provider, PamDevicePostureCheck.DiskEncrypted, facts.encrypted === true, detail));
  }

  const minOs = checks[PamDevicePostureCheck.MinimumOsVersion];
  const platformKey = facts.platform === "macos" || facts.platform === "windows" ? facts.platform : null;
  const required = minOs && platformKey ? minOs[platformKey] : undefined;
  if (minOs && !facts.platform) {
    results.push(
      check(
        provider,
        PamDevicePostureCheck.MinimumOsVersion,
        false,
        "SentinelOne doesn't report this device's platform, so its OS version can't be checked."
      )
    );
  } else if (required) {
    const os = facts.osName || "The OS";
    const passed = Boolean(facts.osVersion) && compareVersions(facts.osVersion as string, required) >= 0;
    let detail = `${os} ${facts.osVersion} is below the ${required} minimum.`;
    if (!facts.osVersion) detail = "SentinelOne doesn't report this device's OS version.";
    else if (passed) detail = `${os} ${facts.osVersion} meets the ${required} minimum.`;
    results.push(check(provider, PamDevicePostureCheck.MinimumOsVersion, passed, detail));
  }

  const checkIn = checks[PamDevicePostureCheck.RecentCheckIn];
  if (checkIn) {
    const lastCheckIn = facts.lastCheckInAt ? new Date(facts.lastCheckInAt) : null;
    const hoursAgo =
      lastCheckIn && !Number.isNaN(lastCheckIn.getTime())
        ? Math.max(0, (now.getTime() - lastCheckIn.getTime()) / 3_600_000)
        : null;
    let detail = "SentinelOne has no check-in for this device.";
    if (hoursAgo !== null) {
      detail =
        hoursAgo <= checkIn.maxHours
          ? `Last check-in ${formatAgo(hoursAgo)}.`
          : `Last check-in ${formatAgo(hoursAgo)}, more than ${checkIn.maxHours} hours.`;
    }
    results.push(
      check(provider, PamDevicePostureCheck.RecentCheckIn, hoursAgo !== null && hoursAgo <= checkIn.maxHours, detail)
    );
  }

  return results;
};

export const evaluateDevicePosture = (
  policy: TPamDevicePosturePolicy,
  facts: TDevicePostureFacts,
  now = new Date()
): { passed: boolean; checks: TPamDevicePostureCheckResult[]; error: string | null } => {
  const checks: TPamDevicePostureCheckResult[] = [];
  let error: string | null = null;
  if (!policy.providers.length) {
    return {
      passed: false,
      checks,
      error:
        "The device posture policy can't be read. Ask an admin to review the account template's Require Device Posture settings."
    };
  }

  policy.providers.forEach((config) => {
    const entry = facts[config.connectionId];
    if (!entry || "error" in entry) {
      error = error ?? (entry && "error" in entry ? entry.error : "The device wasn't checked with this provider.");
      return;
    }
    if (config.provider === PamDevicePostureProvider.SentinelOne) {
      checks.push(...evaluateSentinelOneChecks(config, entry.facts, now));
    }
  });

  return { passed: !error && checks.every((result) => result.passed), checks, error };
};

export const getDevicePostureProviderNames = (policy: TPamDevicePosturePolicy | null | undefined) => [
  ...new Set((policy?.providers ?? []).map((config) => PAM_DEVICE_POSTURE_PROVIDER_NAMES[config.provider]))
];

export const describeDevice = (facts: TDevicePostureFacts, serial: string) => {
  const found = Object.values(facts).find(
    (entry): entry is { facts: TSentinelOneDeviceFacts } => "facts" in entry && entry.facts.found
  )?.facts;
  return {
    serial,
    model: found?.model ?? null,
    os: found ? [found.osName, found.osVersion].filter(Boolean).join(" ") || null : null
  };
};
