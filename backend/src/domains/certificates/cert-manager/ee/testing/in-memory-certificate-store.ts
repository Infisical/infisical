import { randomUUID } from "node:crypto";

import type { TCertificateIdentifierQuery } from "../models/certificate-lookup";
import { TCertificateMatch, TCertificateStore } from "../services/dependencies";

export type TInMemoryCertificate = {
  orgId: string;
  projectId: string;
  serialNumber: string;
  commonName: string;
  fingerprintSha1?: string;
  fingerprintSha256?: string;
};

export class InMemoryCertificateStore implements TCertificateStore {
  private readonly rows = new Map<string, TInMemoryCertificate>();

  private readonly certificateOfRequest = new Map<string, string | null>();

  addCertificate(certificate: TInMemoryCertificate): string {
    const id = randomUUID();
    this.rows.set(id, certificate);
    return id;
  }

  addRequest(certificateId: string | null): string {
    const id = randomUUID();
    this.certificateOfRequest.set(id, certificateId);
    return id;
  }

  async findByAnyIdentifierInOrg({
    orgId,
    projectId,
    certificateId,
    serialNumbers,
    fingerprintSha1,
    fingerprintSha256
  }: TCertificateIdentifierQuery & { orgId: string; projectId?: string }): Promise<TCertificateMatch[]> {
    return this.inScope(orgId, projectId)
      .filter(
        ([id, row]) =>
          (certificateId !== undefined && id === certificateId) ||
          serialNumbers.includes(row.serialNumber) ||
          (fingerprintSha1 !== undefined && row.fingerprintSha1 === fingerprintSha1) ||
          (fingerprintSha256 !== undefined && row.fingerprintSha256 === fingerprintSha256)
      )
      .map(([id, row]) => ({ id, serialNumber: row.serialNumber }));
  }

  async findByCommonNameInOrg({
    orgId,
    projectId,
    commonName,
    limit
  }: {
    orgId: string;
    projectId?: string;
    commonName: string;
    limit: number;
  }): Promise<TCertificateMatch[]> {
    return this.inScope(orgId, projectId)
      .filter(([, row]) => row.commonName.toLowerCase() === commonName.toLowerCase())
      .slice(0, limit)
      .map(([id, row]) => ({ id, serialNumber: row.serialNumber }));
  }

  async listRequestIdsByCertificateIds(certificateIds: string[]): Promise<string[]> {
    const wanted = new Set(certificateIds);
    return [...this.certificateOfRequest.entries()]
      .filter(([, certificateId]) => certificateId !== null && wanted.has(certificateId))
      .map(([id]) => id);
  }

  private inScope(orgId: string, projectId?: string): [string, TInMemoryCertificate][] {
    return [...this.rows.entries()].filter(
      ([, row]) => row.orgId === orgId && (projectId === undefined || row.projectId === projectId)
    );
  }
}
