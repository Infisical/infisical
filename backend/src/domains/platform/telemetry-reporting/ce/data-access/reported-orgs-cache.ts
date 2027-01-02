import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import type { TReportedOrgsCache, TReportedUsage } from "../services/dependencies";

// Frozen: an org missing from these lists is never zeroed in PostHog.
const ReportedOrgsKeys: Record<TReportedUsage, string> = {
  pam: "telemetry-pam-org-usage-reported-orgs",
  gateway: "telemetry-gateway-org-usage-reported-orgs"
};

export class ReportedOrgsCache implements TReportedOrgsCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  async list(usage: TReportedUsage): Promise<string[]> {
    return JSON.parse((await this.keyStore.getItemPrimary(ReportedOrgsKeys[usage])) || "[]") as string[];
  }

  async save(usage: TReportedUsage, orgIds: string[]): Promise<void> {
    await this.keyStore.setItem(ReportedOrgsKeys[usage], JSON.stringify(orgIds));
  }
}
