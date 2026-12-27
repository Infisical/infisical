import { TableName, TKmipClientCertificates } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { KmipCertificateSerial } from "../models/kmip-certificate-serial";
import { KmipClientCertificate } from "../models/kmip-client-certificate";
import { TKmipClientCertificateStore } from "../services/dependencies";

export class KmipClientCertificateStore implements TKmipClientCertificateStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findBySerial(serial: KmipCertificateSerial, options?: TReadOptions): Promise<KmipClientCertificate | null> {
    if (serial.candidates.length === 0) return null;
    try {
      const row = (await this.connection
        .reader(options)(TableName.KmipClientCertificates)
        .whereIn("serialNumber", serial.candidates)
        .first()) as TKmipClientCertificates | undefined;
      return row ? KmipClientCertificate.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindKmipClientCertificateBySerial" });
    }
  }

  async insert(certificate: KmipClientCertificate): Promise<void> {
    try {
      await this.connection.writer()(TableName.KmipClientCertificates).insert(certificate.toJSON());
    } catch (error) {
      throw new DatabaseError({ error, name: "InsertKmipClientCertificate" });
    }
  }
}
