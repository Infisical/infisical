import { TableName } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import type { TCertificateIdentifierQuery } from "../models/certificate-lookup";
import { TCertificateMatch, TCertificateStore } from "../services/dependencies";

// Reads certificates and certificate_requests, which no domain owns yet. Declared exception, see ../../AGENTS.md.
export class CertificateStore implements TCertificateStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findByAnyIdentifierInOrg(
    {
      orgId,
      projectId,
      certificateId,
      serialNumbers,
      fingerprintSha1,
      fingerprintSha256
    }: TCertificateIdentifierQuery & { orgId: string; projectId?: string },
    options?: TReadOptions
  ): Promise<TCertificateMatch[]> {
    // An empty group of alternatives would match every certificate in the org.
    if (!certificateId && !serialNumbers.length && !fingerprintSha1 && !fingerprintSha256) return [];

    try {
      const query = this.connection
        .reader(options)(TableName.Certificate)
        .join(TableName.Project, `${TableName.Certificate}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .where((match) => {
          if (certificateId) void match.orWhere(`${TableName.Certificate}.id`, certificateId);
          if (serialNumbers.length) void match.orWhereIn(`${TableName.Certificate}.serialNumber`, serialNumbers);
          if (fingerprintSha1) void match.orWhere(`${TableName.Certificate}.fingerprintSha1`, fingerprintSha1);
          if (fingerprintSha256) void match.orWhere(`${TableName.Certificate}.fingerprintSha256`, fingerprintSha256);
        })
        .select(`${TableName.Certificate}.id`, `${TableName.Certificate}.serialNumber`);

      if (projectId) void query.where(`${TableName.Certificate}.projectId`, projectId);

      return (await query) as TCertificateMatch[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificates by any identifier in org" });
    }
  }

  // Served by the `lower("commonName")` index.
  async findByCommonNameInOrg(
    { orgId, projectId, commonName, limit }: { orgId: string; projectId?: string; commonName: string; limit: number },
    options?: TReadOptions
  ): Promise<TCertificateMatch[]> {
    try {
      const query = this.connection
        .reader(options)(TableName.Certificate)
        .join(TableName.Project, `${TableName.Certificate}.projectId`, `${TableName.Project}.id`)
        .where(`${TableName.Project}.orgId`, orgId)
        .whereRaw(`lower("${TableName.Certificate}"."commonName") = ?`, [commonName.toLowerCase()])
        .select(`${TableName.Certificate}.id`, `${TableName.Certificate}.serialNumber`)
        .limit(limit);

      if (projectId) void query.where(`${TableName.Certificate}.projectId`, projectId);

      return (await query) as TCertificateMatch[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificates by common name in org" });
    }
  }

  async listRequestIdsByCertificateIds(certificateIds: string[], options?: TReadOptions): Promise<string[]> {
    if (!certificateIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.CertificateRequests)
        .where(inList(knex, "certificateId", certificateIds, "uuid"))
        .select("id")) as { id: string }[];
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "List certificate request IDs by certificate IDs" });
    }
  }
}
