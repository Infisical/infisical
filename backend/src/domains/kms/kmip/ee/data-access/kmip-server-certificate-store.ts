import { TableName, TKmipOrgServerCertificates } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { KmipCertificateSerial } from "../models/kmip-certificate-serial";
import { KmipServerCertificate } from "../models/kmip-server-certificate";
import { TKmipServerCertificateStore } from "../services/dependencies";

export class KmipServerCertificateStore implements TKmipServerCertificateStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findInOrgBySerial(
    { orgId, serial }: { orgId: string; serial: KmipCertificateSerial },
    options?: TReadOptions
  ): Promise<KmipServerCertificate | null> {
    if (serial.candidates.length === 0) return null;
    try {
      const row = (await this.connection
        .reader(options)(TableName.KmipOrgServerCertificates)
        .where({ orgId })
        .whereIn("serialNumber", serial.candidates)
        .first()) as TKmipOrgServerCertificates | undefined;
      return row ? KmipServerCertificate.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindKmipServerCertificateInOrgBySerial" });
    }
  }

  async insert(certificate: KmipServerCertificate): Promise<void> {
    try {
      await this.connection.writer()(TableName.KmipOrgServerCertificates).insert(certificate.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertKmipServerCertificate" });
    }
  }
}
