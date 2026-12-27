import { randomUUID } from "node:crypto";

import { TKmipServers } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipServerCertificateTtl } from "./kmip-server-certificate-ttl";

export type TKmipServerRecord = TKmipServers;

export type TKmipServerCertificateConfig = {
  hostnamesOrIps: string;
  ttl: string;
  commonName: string;
  // Unset means the org CA's own algorithm.
  keyAlgorithm?: CertKeyAlgorithm;
};

// A KMIP server enrolled in an org. It holds the settings its TLS certificate is issued with, so the daemon doesn't
// pass them on every launch. Admins and logins write its row column by column, so it has no change methods.
export class KmipServer {
  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private readonly nameValue: string,
    private readonly tokenVersionValue: number,
    private readonly hostnamesOrIpsValue: string | null,
    private readonly ttlValue: string | null,
    private readonly keyAlgorithmValue: string | null,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  static create(
    {
      orgId,
      name,
      hostnamesOrIps,
      ttl = null,
      keyAlgorithm = null
    }: {
      orgId: string;
      name: string;
      hostnamesOrIps: string;
      ttl?: string | null;
      keyAlgorithm?: string | null;
    },
    now: Date = new Date()
  ): KmipServer {
    return new KmipServer(randomUUID(), orgId, name, 0, hostnamesOrIps, ttl, keyAlgorithm, now, now);
  }

  static restore({
    id,
    orgId,
    name,
    tokenVersion,
    hostnamesOrIps,
    ttl,
    keyAlgorithm,
    createdAt,
    updatedAt
  }: TKmipServerRecord): KmipServer {
    return new KmipServer(
      id,
      orgId,
      name,
      tokenVersion,
      hostnamesOrIps ?? null,
      ttl ?? null,
      keyAlgorithm ?? null,
      createdAt,
      updatedAt
    );
  }

  get id(): string {
    return this.idValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get name(): string {
    return this.nameValue;
  }

  get tokenVersion(): number {
    return this.tokenVersionValue;
  }

  // The common name is the server's name because it is cosmetic: clients verify the SANs.
  certificateConfig(): TKmipServerCertificateConfig {
    if (!this.hostnamesOrIpsValue) {
      throw new RuleViolationError({
        message: "KMIP server has no hostnames or IPs configured. Set them before connecting."
      });
    }
    return {
      hostnamesOrIps: this.hostnamesOrIpsValue,
      ttl: this.ttlValue ?? KmipServerCertificateTtl.DEFAULT,
      commonName: this.nameValue,
      keyAlgorithm: (this.keyAlgorithmValue as CertKeyAlgorithm | null) ?? undefined
    };
  }

  toJSON(): TKmipServerRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      name: this.nameValue,
      tokenVersion: this.tokenVersionValue,
      hostnamesOrIps: this.hostnamesOrIpsValue,
      ttl: this.ttlValue,
      keyAlgorithm: this.keyAlgorithmValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
