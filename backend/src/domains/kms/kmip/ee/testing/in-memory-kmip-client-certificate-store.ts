import { KmipCertificateSerial } from "../models/kmip-certificate-serial";
import { KmipClientCertificate, TKmipClientCertificateRecord } from "../models/kmip-client-certificate";
import { TKmipClientCertificateStore } from "../services/dependencies";
import { InMemoryKmipClientStore } from "./in-memory-kmip-client-store";

// Skips a certificate whose client is gone, as the foreign key cascade would have removed it.
export class InMemoryKmipClientCertificateStore implements TKmipClientCertificateStore {
  private rows = new Map<string, TKmipClientCertificateRecord>();

  constructor(private readonly kmipClientStore: InMemoryKmipClientStore) {}

  async findBySerial(serial: KmipCertificateSerial): Promise<KmipClientCertificate | null> {
    const row = [...this.rows.values()].find(
      (candidate) =>
        serial.candidates.includes(candidate.serialNumber) && this.kmipClientStore.has(candidate.kmipClientId)
    );
    return row ? KmipClientCertificate.restore(row) : null;
  }

  async insert(certificate: KmipClientCertificate): Promise<void> {
    const row = certificate.toJSON();
    if (!this.kmipClientStore.has(row.kmipClientId)) throw new Error(`KMIP client ${row.kmipClientId} does not exist`);
    this.rows.set(row.id, row);
  }

  snapshot(): unknown {
    return new Map(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = new Map(snapshot as Map<string, TKmipClientCertificateRecord>);
  }
}
