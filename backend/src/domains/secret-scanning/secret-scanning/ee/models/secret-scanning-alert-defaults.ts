export const SECRET_SCANNING_RESOURCE_TYPE = "secret-scanning.data-source";

export enum SecretScanningAlertEvent {
  SecretsDetected = "secret-scanning.data-source.secrets-detected",
  ScanFailed = "secret-scanning.data-source.scan-failed"
}

export const SECRET_SCANNING_ALERT_NAMES: Record<SecretScanningAlertEvent, string> = {
  [SecretScanningAlertEvent.SecretsDetected]: "Secrets detected",
  [SecretScanningAlertEvent.ScanFailed]: "Secret scanning failed"
};

// What a data source starts with unless its creator chooses otherwise. A migration gave the same alerts to the data
// sources that existed before alerts did.
export const SECRET_SCANNING_DEFAULT_ALERTS: { eventType: SecretScanningAlertEvent; name: string }[] = Object.values(
  SecretScanningAlertEvent
).map((eventType) => ({ eventType, name: SECRET_SCANNING_ALERT_NAMES[eventType] }));
