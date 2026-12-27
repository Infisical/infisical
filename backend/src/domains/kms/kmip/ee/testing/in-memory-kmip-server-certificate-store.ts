import { KmipCertificateSerial } from "../models/kmip-certificate-serial";
import { KmipServerCertificate, TKmipServerCertificateRecord } from "../models/kmip-server-certificate";
import { TKmipServerCertificateStore } from "../services/dependencies";

export class InMemoryKmipServerCertificateStore implements TKmipServerCertificateStore {
  private rows = new Map<string, TKmipServerCertificateRecord>();

  async findInOrgBySerial({
    orgId,
    serial
  }: {
    orgId: string;
    serial: KmipCertificateSerial;
  }): Promise<KmipServerCertificate | null> {
    const row = [...this.rows.values()].find(
      (candidate) => candidate.orgId === orgId && serial.candidates.includes(candidate.serialNumber)
    );
    return row ? KmipServerCertificate.restore(row) : null;
  }

  async insert(certificate: KmipServerCertificate): Promise<void> {
    const row = certificate.toJSON();
    this.rows.set(row.id, row);
  }

  snapshot(): unknown {
    return new Map(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = new Map(snapshot as Map<string, TKmipServerCertificateRecord>);
  }
}
