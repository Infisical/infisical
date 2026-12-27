import { TKmsPermissionService } from "@app/domains/kms/kms/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { ProjectPermissionKmipActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipClient, KmipPermission, TKmipClientRecord } from "../../models/kmip-client";
import { KmipClientCertificate } from "../../models/kmip-client-certificate";
import {
  TKmipClientCertificateStore,
  TKmipClientChanges,
  TKmipClientStore,
  TListKmipClientsQuery
} from "../dependencies";
import { issueKmipClientCertificate } from "../helpers/kmip-certificate";
import { TOrgKmipCaService } from "../org-kmip-ca/service";

export type TIssuedKmipClientCertificateView = {
  serialNumber: string;
  certificate: string;
  certificateChain: string;
  projectId: string;
  // Set only when Infisical generated the key pair.
  privateKey?: string;
};

export type TKmipClientService = {
  create(input: {
    actor: TActorContext;
    projectId: string;
    name: string;
    description?: string;
    permissions: KmipPermission[];
  }): Promise<TKmipClientRecord>;
  update(input: TKmipClientChanges & { actor: TActorContext; id: string }): Promise<TKmipClientRecord>;
  delete(input: { actor: TActorContext; id: string }): Promise<TKmipClientRecord>;
  get(input: { actor: TActorContext; id: string }): Promise<TKmipClientRecord>;
  list(
    input: TListKmipClientsQuery & { actor: TActorContext }
  ): Promise<{ kmipClients: TKmipClientRecord[]; totalCount: number }>;
  issueCertificate(input: {
    actor: TActorContext;
    clientId: string;
    ttl: string;
    keyAlgorithm?: CertKeyAlgorithm;
    csr?: string;
  }): Promise<TIssuedKmipClientCertificateView>;
};

const kmipClientNotFound = (id: string) =>
  new EntityNotFoundError({ message: `KMIP client with ID ${id} does not exist` });

export class KmipClientService implements TKmipClientService {
  constructor(
    private readonly kmipClientStore: TKmipClientStore,
    private readonly kmipClientCertificateStore: TKmipClientCertificateStore,
    private readonly kmsPermissionService: TKmsPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly orgKmipCaService: TOrgKmipCaService
  ) {}

  async create({ actor, projectId, name, description, permissions }: Parameters<TKmipClientService["create"]>[0]) {
    if (crypto.isFipsModeEnabled()) {
      throw new RuleViolationError({ message: "KMIP is currently not supported in FIPS mode of operation." });
    }

    const permission = await this.kmsPermissionService.getKmsPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionKmipActions.CreateClients, subject: ProjectPermissionSub.Kmip });

    const plan = await this.licenseService.getPlan(actor.org.id);
    plan.assert(PlanFeature.Kmip, "Failed to create KMIP client. Upgrade your plan to enterprise.");

    const kmipClient = KmipClient.create({ projectId, name, description, permissions });
    await this.kmipClientStore.insert(kmipClient);
    return kmipClient.toJSON();
  }

  async update({ actor, id, name, description, permissions }: Parameters<TKmipClientService["update"]>[0]) {
    const kmipClient = await this.requireClient(id);

    const plan = await this.licenseService.getPlan(actor.org.id);
    plan.assert(PlanFeature.Kmip, "Failed to update KMIP client. Upgrade your plan to enterprise.");

    const permission = await this.kmsPermissionService.getKmsPermission({ actor, projectId: kmipClient.projectId });
    permission.assert({ action: ProjectPermissionKmipActions.UpdateClients, subject: ProjectPermissionSub.Kmip });

    const updated = await this.kmipClientStore.update(id, { name, description, permissions });
    if (!updated) throw kmipClientNotFound(id);
    return updated.toJSON();
  }

  async delete({ actor, id }: Parameters<TKmipClientService["delete"]>[0]) {
    const kmipClient = await this.requireClient(id);

    const permission = await this.kmsPermissionService.getKmsPermission({ actor, projectId: kmipClient.projectId });
    permission.assert({ action: ProjectPermissionKmipActions.DeleteClients, subject: ProjectPermissionSub.Kmip });

    const deleted = await this.kmipClientStore.delete(id);
    if (!deleted) throw kmipClientNotFound(id);
    return deleted.toJSON();
  }

  async get({ actor, id }: Parameters<TKmipClientService["get"]>[0]) {
    const kmipClient = await this.requireClient(id);

    const permission = await this.kmsPermissionService.getKmsPermission({ actor, projectId: kmipClient.projectId });
    permission.assert({ action: ProjectPermissionKmipActions.ReadClients, subject: ProjectPermissionSub.Kmip });

    return kmipClient.toJSON();
  }

  async list({ actor, ...query }: Parameters<TKmipClientService["list"]>[0]) {
    const permission = await this.kmsPermissionService.getKmsPermission({ actor, projectId: query.projectId });
    permission.assert({ action: ProjectPermissionKmipActions.ReadClients, subject: ProjectPermissionSub.Kmip });

    const { kmipClients, totalCount } = await this.kmipClientStore.listByProject(query);
    return { kmipClients: kmipClients.map((kmipClient) => kmipClient.toJSON()), totalCount };
  }

  async issueCertificate({
    actor,
    clientId,
    ttl,
    keyAlgorithm,
    csr
  }: Parameters<TKmipClientService["issueCertificate"]>[0]) {
    const kmipClient = await this.requireClient(clientId);

    const plan = await this.licenseService.getPlan(actor.org.id);
    plan.assert(PlanFeature.Kmip, "Failed to create KMIP client. Upgrade your plan to enterprise.");

    const permission = await this.kmsPermissionService.getKmsPermission({ actor, projectId: kmipClient.projectId });
    permission.assert({
      action: ProjectPermissionKmipActions.GenerateClientCertificates,
      subject: ProjectPermissionSub.Kmip
    });

    const { clientCa, serverCa } = await this.orgKmipCaService.getOrgCas(actor.org.id);
    const issued = await issueKmipClientCertificate({
      clientCa,
      serverCa,
      clientId,
      projectId: kmipClient.projectId,
      ttl,
      keyAlgorithm,
      csr
    });

    await this.kmipClientCertificateStore.insert(
      KmipClientCertificate.create({
        kmipClientId: clientId,
        serialNumber: issued.serialNumber,
        keyAlgorithm: issued.keyAlgorithm,
        issuedAt: issued.issuedAt,
        expiration: issued.expiration
      })
    );

    return {
      serialNumber: issued.serialNumber,
      certificate: issued.certificate.toString("pem"),
      certificateChain: issued.certificateChain,
      projectId: kmipClient.projectId,
      ...(issued.privateKey && { privateKey: issued.privateKey })
    };
  }

  private async requireClient(id: string): Promise<KmipClient> {
    const kmipClient = await this.kmipClientStore.findById(id);
    if (!kmipClient) throw kmipClientNotFound(id);
    return kmipClient;
  }
}
