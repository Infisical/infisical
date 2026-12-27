import { TReadOptions } from "@app/domains/lib/data-access";
import { OrderByDirection } from "@app/lib/types";

import { KmipCertificateSerial } from "../models/kmip-certificate-serial";
import { KmipClient, KmipPermission } from "../models/kmip-client";
import { KmipClientCertificate } from "../models/kmip-client-certificate";
import { KmipServer } from "../models/kmip-server";
import { KmipServerCertificate } from "../models/kmip-server-certificate";
import { OrgKmipCa } from "../models/org-kmip-ca";

export enum KmipClientOrderBy {
  Name = "name"
}

export type TListKmipClientsQuery = {
  projectId: string;
  offset: number;
  limit: number;
  orderBy: KmipClientOrderBy;
  orderDirection: OrderByDirection;
  // Case-insensitive match anywhere in the name; % and _ match themselves.
  search?: string;
};

// Set at least one field. One left undefined keeps its stored value.
export type TKmipClientChanges = {
  name?: string;
  description?: string;
  permissions?: KmipPermission[];
};

export type TKmipClientStore = {
  findById(id: string, options?: TReadOptions): Promise<KmipClient | null>;
  findInProject(input: { id: string; projectId: string }, options?: TReadOptions): Promise<KmipClient | null>;
  findInProjectWithOrg(
    input: { id: string; projectId: string },
    options?: TReadOptions
  ): Promise<{ kmipClient: KmipClient; orgId: string } | null>;
  // totalCount ignores offset and limit, also on a page past the last client.
  listByProject(
    query: TListKmipClientsQuery,
    options?: TReadOptions
  ): Promise<{ kmipClients: KmipClient[]; totalCount: number }>;
  // Clients of the org's KMS projects, leaving out projects scheduled for deletion.
  countInOrg(orgId: string, options?: TReadOptions): Promise<number>;
  insert(kmipClient: KmipClient): Promise<void>;
  update(id: string, changes: TKmipClientChanges): Promise<KmipClient | null>;
  // Its certificates go with it.
  delete(id: string): Promise<KmipClient | null>;
};

export type TKmipClientCertificateStore = {
  findBySerial(serial: KmipCertificateSerial, options?: TReadOptions): Promise<KmipClientCertificate | null>;
  insert(certificate: KmipClientCertificate): Promise<void>;
};

// Set at least one field. One left undefined keeps its stored value; a null ttl goes back to the default.
export type TKmipServerCertificateConfigChanges = {
  hostnamesOrIps?: string;
  ttl?: string | null;
  keyAlgorithm?: string;
};

export type TKmipServerStore = {
  findById(id: string, options?: TReadOptions): Promise<KmipServer | null>;
  findInOrg(input: { id: string; orgId: string }, options?: TReadOptions): Promise<KmipServer | null>;
  listByOrg(orgId: string, options?: TReadOptions): Promise<KmipServer[]>;
  // Refuses a duplicate name with RuleViolationError `A KMIP server named "${name}" already exists`.
  insert(kmipServer: KmipServer): Promise<void>;
  updateCertificateConfig(id: string, changes: TKmipServerCertificateConfigChanges): Promise<KmipServer | null>;
  // Null when the server is gone.
  bumpTokenVersion(id: string): Promise<KmipServer | null>;
  delete(id: string): Promise<KmipServer | null>;
};

export type TKmipServerCertificateStore = {
  findInOrgBySerial(
    input: { orgId: string; serial: KmipCertificateSerial },
    options?: TReadOptions
  ): Promise<KmipServerCertificate | null>;
  insert(certificate: KmipServerCertificate): Promise<void>;
};

export type TOrgKmipCaStore = {
  findByOrg(orgId: string, options?: TReadOptions): Promise<OrgKmipCa | null>;
  insert(ca: OrgKmipCa): Promise<void>;
};

// Frozen advisory lock id (see data-access/kmip-locks.ts), held until the transaction ends.
export type TKmipLocks = {
  orgKmipCaInit(orgId: string): Promise<void>;
};

export type TKmipStores = {
  kmipServerStore: TKmipServerStore;
  orgKmipCaStore: TOrgKmipCaStore;
  kmipLocks: TKmipLocks;
};
