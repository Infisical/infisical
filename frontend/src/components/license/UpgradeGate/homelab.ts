import { CapabilityUpgradeIntent } from "./capability-upgrade-intents";
import { UpgradeFeature, UpgradeIntent } from "./upgrade-intents";

export type HomelabExclusion = { feature: string; detail: string };

// Mirrors what the License Server's homelab plans leave out.
const EXCLUDED_CAPABILITIES: Partial<Record<CapabilityUpgradeIntent["featureKey"], string>> = {
  scim: "SCIM provisioning",
  audit_logs: "Audit logs",
  audit_log_retention_days: "Audit log retention",
  audit_log_streams: "Audit log streaming",
  hsm: "Hardware Security Modules"
};

export const getHomelabExclusion = (
  intent: UpgradeIntent | CapabilityUpgradeIntent,
  maxInternalCas: number | null
): HomelabExclusion | null => {
  if ("scope" in intent) {
    const feature = EXCLUDED_CAPABILITIES[intent.featureKey];
    if (!feature) return null;
    return { feature, detail: `${feature} isn't included in a Homelab license.` };
  }
  if (intent.featureKey === UpgradeFeature.CertificateAuthorities) {
    const cap =
      typeof maxInternalCas === "number"
        ? `up to ${maxInternalCas} internal certificate authorities`
        : "a limited number of internal certificate authorities";
    return {
      feature: "More certificate authorities",
      detail: `A Homelab license includes ${cap}, and this instance has reached that limit.`
    };
  }
  return null;
};
