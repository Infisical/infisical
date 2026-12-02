import { AppConnection } from "@app/services/app-connection/app-connection-enums";

export enum PamDevicePostureProvider {
  SentinelOne = "sentinelone"
}

export enum PamDevicePostureCheck {
  ProtectedDevice = "protected-device",
  DiskEncrypted = "disk-encrypted",
  MinimumOsVersion = "minimum-os-version",
  DeviceIdentity = "device-identity",
  ApprovedDevice = "approved-device"
}

export enum PamDeviceVerificationStatus {
  Pending = "pending",
  Passed = "passed",
  Failed = "failed",
  Error = "error",
  Expired = "expired"
}

export enum PamDevicePlatform {
  MacOS = "macos",
  Windows = "windows",
  Linux = "linux"
}

export enum PamDevicePostureErrorCode {
  VerificationRequired = "DEVICE_VERIFICATION_REQUIRED",
  CodeExpired = "DEVICE_VERIFICATION_CODE_EXPIRED",
  CodeOwnedByAnotherUser = "DEVICE_VERIFICATION_OTHER_USER",
  PostureFailed = "DEVICE_POSTURE_FAILED"
}

export enum PamDevicePostureScope {
  Template = "template"
}

export const PAM_DEVICE_POSTURE_FAILED_MESSAGE =
  "This device doesn't meet your organization's device requirements. Contact your IT team.";
export const PAM_DEVICE_POSTURE_WRONG_DEVICE_MESSAGE =
  "This access was approved for another device. Use that device, or request access again in Infisical in your browser.";
export const PAM_DEVICE_POSTURE_ERROR_MESSAGE =
  "Infisical couldn't check this device. Try again in a few minutes, or contact your IT team if it keeps happening.";

export const PAM_DEVICE_POSTURE_PROVIDER_NAMES: Record<PamDevicePostureProvider, string> = {
  [PamDevicePostureProvider.SentinelOne]: "SentinelOne"
};

export const PAM_DEVICE_POSTURE_PROVIDER_APPS: Record<PamDevicePostureProvider, AppConnection> = {
  [PamDevicePostureProvider.SentinelOne]: AppConnection.SentinelOne
};

export const PAM_DEVICE_POSTURE_CHECK_LABELS: Record<PamDevicePostureCheck, string> = {
  [PamDevicePostureCheck.ProtectedDevice]: "Protected Device",
  [PamDevicePostureCheck.DiskEncrypted]: "Disk Encrypted",
  [PamDevicePostureCheck.MinimumOsVersion]: "Minimum OS Version",
  [PamDevicePostureCheck.DeviceIdentity]: "Device Identity",
  [PamDevicePostureCheck.ApprovedDevice]: "Approved Device"
};

export const PAM_DEVICE_VERIFICATION_CODE_TTL_MS = 5 * 60 * 1000;
export const PAM_DEVICE_VERIFICATION_VALIDITY_MS = 5 * 60 * 1000;
