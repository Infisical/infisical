import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionKmipServerActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ResourceAuthMethodType,
  ResourceType,
  TAuthMethodView,
  TBindAuthMethodInput,
  TResourceAuthMethodService
} from "@app/domains/platform/resource-auth/ce/module";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipServer, TKmipServerRecord } from "../../models/kmip-server";
import { KmipServerCertificate } from "../../models/kmip-server-certificate";
import { KmipServerCertificateTtl } from "../../models/kmip-server-certificate-ttl";
import {
  TKmipServerCertificateConfigChanges,
  TKmipServerCertificateStore,
  TKmipServerStore,
  TKmipStores
} from "../dependencies";
import { assertKmipProxyAccess } from "../helpers/assert-kmip-proxy-access";
import { issueKmipServerCertificate } from "../helpers/kmip-certificate";
import { loadKmipServer } from "../helpers/load-kmip-server";
import { TOrgKmipCaService } from "../org-kmip-ca/service";

export type TCreateKmipServerAuthMethod = Extract<
  TBindAuthMethodInput,
  { method: ResourceAuthMethodType.Aws | ResourceAuthMethodType.Token }
>;

export type TKmipServerWithAuthMethod = { kmipServer: TKmipServerRecord; authMethod: TAuthMethodView };

// The certificate a KMIP server presents, its key and the chains around it, all PEM, with the settings it was issued
// with for the audit log.
export type TKmipServerCredentials = {
  certificate: string;
  certificateChain: string;
  privateKey: string;
  clientCertificateChain: string;
  serverCertificateSerialNumber: string;
  hostnamesOrIps: string;
  commonName: string;
  keyAlgorithm: CertKeyAlgorithm;
  ttl: string;
};

export type TKmipServerService = {
  createKmipServer(input: {
    actor: TActorContext;
    name: string;
    hostnamesOrIps: string;
    ttl?: string;
    keyAlgorithm?: string;
    authMethod: TCreateKmipServerAuthMethod;
  }): Promise<TKmipServerWithAuthMethod>;
  // Set at least one field.
  updateKmipServer(
    input: TKmipServerCertificateConfigChanges & { actor: TActorContext; kmipServerId: string }
  ): Promise<TKmipServerRecord>;
  getKmipServer(input: { actor: TActorContext; kmipServerId: string }): Promise<TKmipServerWithAuthMethod>;
  listKmipServers(input: { actor: TActorContext }): Promise<TKmipServerRecord[]>;
  deleteKmipServer(input: { actor: TActorContext; kmipServerId: string }): Promise<TKmipServerRecord>;
  // For KMIP server access tokens only: the certificate settings come from the stored server.
  connectKmipServer(input: { actor: TActorContext }): Promise<TKmipServerCredentials>;
  // Legacy machine identities bring the certificate settings themselves and have no stored server.
  registerKmipServer(input: {
    actor: TActorContext;
    hostnamesOrIps: string;
    ttl: string;
    commonName?: string;
    keyAlgorithm?: CertKeyAlgorithm;
  }): Promise<TKmipServerCredentials>;
};

export class KmipServerService implements TKmipServerService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TKmipStores>,
    private readonly kmipServerStore: TKmipServerStore,
    private readonly kmipServerCertificateStore: TKmipServerCertificateStore,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly resourceAuthMethodService: TResourceAuthMethodService,
    private readonly licenseService: TLicenseService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly orgKmipCaService: TOrgKmipCaService
  ) {}

  async createKmipServer({
    actor,
    authMethod,
    ...fields
  }: {
    actor: TActorContext;
    name: string;
    hostnamesOrIps: string;
    ttl?: string;
    keyAlgorithm?: string;
    authMethod: TCreateKmipServerAuthMethod;
  }): Promise<TKmipServerWithAuthMethod> {
    await this.assertPermission(actor, OrgPermissionKmipServerActions.CreateKmipServers);

    const kmipServer = KmipServer.create({ ...fields, orgId: actor.org.id });
    await this.transactionRunner.run(async ({ stores, tx }) => {
      await stores.kmipServerStore.insert(kmipServer);
      await this.resourceAuthMethodService
        .within(tx)
        .bind({ resource: { type: ResourceType.Kmip, id: kmipServer.id }, authMethod });
    });

    // The bind just committed, so a lagging replica could still miss it.
    return this.withAuthMethod(kmipServer, ReadFrom.Primary);
  }

  async updateKmipServer({
    actor,
    kmipServerId,
    ...changes
  }: TKmipServerCertificateConfigChanges & {
    actor: TActorContext;
    kmipServerId: string;
  }): Promise<TKmipServerRecord> {
    await this.assertPermission(actor, OrgPermissionKmipServerActions.EditKmipServers);
    const { id } = await loadKmipServer(this.kmipServerStore, { id: kmipServerId, orgId: actor.org.id });

    const updated = await this.kmipServerStore.updateCertificateConfig(id, changes);
    if (!updated) throw new EntityNotFoundError({ message: `KMIP server ${id} not found` });
    return updated.toJSON();
  }

  async getKmipServer({
    actor,
    kmipServerId
  }: {
    actor: TActorContext;
    kmipServerId: string;
  }): Promise<TKmipServerWithAuthMethod> {
    const kmipServer = await loadKmipServer(this.kmipServerStore, { id: kmipServerId, orgId: actor.org.id });
    await this.assertPermission(actor, OrgPermissionKmipServerActions.ListKmipServers);
    return this.withAuthMethod(kmipServer);
  }

  async listKmipServers({ actor }: { actor: TActorContext }): Promise<TKmipServerRecord[]> {
    await this.assertPermission(actor, OrgPermissionKmipServerActions.ListKmipServers);
    const kmipServers = await this.kmipServerStore.listByOrg(actor.org.id);
    return kmipServers.map((kmipServer) => kmipServer.toJSON());
  }

  async deleteKmipServer({
    actor,
    kmipServerId
  }: {
    actor: TActorContext;
    kmipServerId: string;
  }): Promise<TKmipServerRecord> {
    await this.assertPermission(actor, OrgPermissionKmipServerActions.DeleteKmipServers);
    const { id } = await loadKmipServer(this.kmipServerStore, { id: kmipServerId, orgId: actor.org.id });

    const deleted = await this.kmipServerStore.delete(id);
    if (!deleted) throw new EntityNotFoundError({ message: `KMIP server ${id} not found` });
    return deleted.toJSON();
  }

  async connectKmipServer({ actor }: { actor: TActorContext }): Promise<TKmipServerCredentials> {
    const kmipServer = await loadKmipServer(this.kmipServerStore, { id: actor.principal.id, orgId: actor.org.id });
    return this.registerKmipServer({ actor, ...kmipServer.certificateConfig() });
  }

  async registerKmipServer({
    actor,
    hostnamesOrIps,
    ttl,
    commonName,
    keyAlgorithm
  }: {
    actor: TActorContext;
    hostnamesOrIps: string;
    ttl: string;
    commonName?: string;
    keyAlgorithm?: CertKeyAlgorithm;
  }): Promise<TKmipServerCredentials> {
    const certificateTtl = KmipServerCertificateTtl.create(ttl);
    await assertKmipProxyAccess(this.orgPermissionService, actor);

    const orgId = actor.org.id;
    const plan = await this.licenseService.getPlan(orgId);
    plan.assert(PlanFeature.Kmip, "Failed to register KMIP server. Upgrade your plan to enterprise.");

    const { privateKey, clientCertificateChain, ...issued } = await issueKmipServerCertificate({
      ...(await this.orgKmipCaService.getOrgCas(orgId)),
      hostnamesOrIps,
      ttl: certificateTtl,
      commonName,
      keyAlgorithm
    });

    const { encryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    await this.kmipServerCertificateStore.insert(
      KmipServerCertificate.create(
        { ...issued, orgId, altNames: hostnamesOrIps },
        (plainText) => encryptor({ plainText }).cipherTextBlob
      )
    );

    return {
      certificate: issued.certificate.toString("pem"),
      certificateChain: issued.certificateChain,
      privateKey,
      clientCertificateChain,
      serverCertificateSerialNumber: issued.serialNumber,
      hostnamesOrIps,
      commonName: issued.commonName,
      keyAlgorithm: issued.keyAlgorithm,
      ttl
    };
  }

  private async assertPermission(actor: TActorContext, action: OrgPermissionKmipServerActions): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action, subject: OrgPermissionSubjects.KmipServer });
  }

  private async withAuthMethod(kmipServer: KmipServer, readFrom?: ReadFrom): Promise<TKmipServerWithAuthMethod> {
    const authMethod = await this.resourceAuthMethodService.getView({
      resource: { type: ResourceType.Kmip, id: kmipServer.id },
      orgId: kmipServer.orgId,
      legacyIdentityId: null,
      readFrom
    });
    if (!authMethod) throw new EntityNotFoundError({ message: "KMIP server has no auth method configured" });
    return { kmipServer: kmipServer.toJSON(), authMethod };
  }
}
