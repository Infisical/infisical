export type TAlertSeverity = "critical" | "error" | "warning" | "info";

export type TAlertItem = {
  id: string;
  // Primary label, such as a certificate's common name.
  title: string;
  // Secondary label, such as a serial number.
  identifier?: string;
  fields?: Array<{ label: string; value: string }>;
  summary?: string;
  severity?: TAlertSeverity;
  resource?: Record<string, unknown>;
  // The item's page in the app; email and Slack link its title there.
  url?: string;
};

// What a provider builds once per run; each channel renders it in its own format.
export type TAlertPayload = {
  alert: {
    id: string;
    name: string;
    orgId: string;
    projectId?: string;
    // Dot-namespaced, such as "pki.certificate".
    resourceType: string;
    resourceId?: string;
    // Display label for the condition, such as "30d".
    condition?: string;
    // Trimmed, and absent when the alert has none.
    description?: string;
    viewUrl: string;
  };
  // Dot-namespaced, such as "pki.certificate.expiration".
  eventKey: string;
  eventLabel: string;
  // CloudEvents `type`, such as "com.infisical.pki.certificate.expiration".
  webhookType: string;
  webhookSource?: string;
  // Display noun of the items, such as "Certificate".
  resourceKind: string;
  // Display noun of what the alert is configured on, such as "Machine Identity".
  resourceOwnerKind: string;
  severity: TAlertSeverity;
  summary: string;
  items: TAlertItem[];
  // Set when a later event may edit this message in place.
  resolvableTargetId?: string;
};
