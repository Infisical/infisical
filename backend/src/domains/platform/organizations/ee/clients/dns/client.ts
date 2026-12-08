import dns from "node:dns/promises";

import { logger } from "@app/lib/logger";

import { TDnsClient } from "../../services/dependencies";

export class DnsClient implements TDnsClient {
  // eslint-disable-next-line class-methods-use-this
  async lookupTxt(name: string): Promise<string[] | null> {
    try {
      const records = await dns.resolveTxt(name);
      return records.map((chunks) => chunks.join(""));
    } catch (error) {
      logger.error(error, "Failed to resolve DNS records for the domain");
      return null;
    }
  }
}
