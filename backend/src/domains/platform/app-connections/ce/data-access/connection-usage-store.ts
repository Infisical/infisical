import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { HoneyTokenStatus } from "@app/ee/services/honey-token/honey-token-enums";
import { DatabaseError } from "@app/lib/errors";
import { sanitizeSqlLikeString } from "@app/lib/fn/string";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { CertificateRequestStatus } from "@app/services/certificate-request/certificate-request-types";

import { TConnectionUsageStore } from "../services/dependencies";

/** Reads other products' tables directly since none of them offers this lookup yet. Move a query out once one does. */
export class ConnectionUsageStore implements TConnectionUsageStore {
  constructor(private readonly connection: TStoreConnection) {}

  // Device posture keeps connection IDs in JSON, so no FK blocks a delete.
  async findDevicePostureTemplateNames(connectionId: string, options?: TReadOptions): Promise<string[]> {
    try {
      const templates = await this.connection
        .reader(options)(TableName.PamAccountTemplate)
        .whereRaw(`policies -> 'device-posture' -> 'providers' @> ?::jsonb`, [JSON.stringify([{ connectionId }])])
        .select("name");
      return templates.map((template: { name: string }) => template.name);
    } catch (error) {
      throw new DatabaseError({ error, name: "ConnectionUsage: findDevicePostureTemplateNames" });
    }
  }

  // DNS zones live in the CA's JSON config, so no FK blocks a delete.
  async hasExternalCaValidatingThrough(connectionId: string): Promise<boolean> {
    try {
      const candidates = await this.connection
        .writer()(TableName.ExternalCertificateAuthority)
        .whereIn("type", [CaType.DIGICERT, CaType.ZEROSSL])
        .whereRaw(`"configuration"::text LIKE ?`, [`%${connectionId}%`])
        .select<{ configuration: unknown }[]>("configuration");

      return candidates.some(({ configuration }) =>
        (configuration as { dnsZones?: { appConnectionId?: string }[] } | null)?.dnsZones?.some(
          (zone) => zone.appConnectionId === connectionId
        )
      );
    } catch (error) {
      throw new DatabaseError({ error, name: "ConnectionUsage: hasExternalCaValidatingThrough" });
    }
  }

  async findPendingCertificateRequestIdsValidatingThrough(connectionId: string, limit: number): Promise<string[]> {
    try {
      const rows = (await this.connection
        .writer()(TableName.CertificateRequests)
        .where("status", CertificateRequestStatus.PENDING_VALIDATION)
        .whereLike("metadata", `%${sanitizeSqlLikeString(connectionId)}%`)
        .select("id", "metadata")
        .limit(limit)) as { id: string; metadata: string | null }[];

      return rows
        .filter(({ metadata }) => {
          try {
            const parsed = JSON.parse(metadata ?? "null") as {
              zerossl?: { dcvRecords?: { appConnectionId?: string }[] };
            } | null;
            return Boolean(parsed?.zerossl?.dcvRecords?.some((record) => record.appConnectionId === connectionId));
          } catch {
            return false;
          }
        })
        .map(({ id }) => id);
    } catch (error) {
      throw new DatabaseError({ error, name: "ConnectionUsage: findPendingCertificateRequestIdsValidatingThrough" });
    }
  }

  // OpenAI honey tokens keep their connection in config with no FK, and checking or revoking them needs it.
  async countUnrevokedHoneyTokens(connectionId: string): Promise<number> {
    try {
      const [{ count }] = await this.connection
        .writer()(TableName.HoneyToken)
        .whereRaw(`"config"->>'connectionId' = ?`, [connectionId])
        .whereNot("status", HoneyTokenStatus.Revoked)
        .count<{ count: string }[]>("id as count");
      return Number(count);
    } catch (error) {
      throw new DatabaseError({ error, name: "ConnectionUsage: countUnrevokedHoneyTokens" });
    }
  }
}
