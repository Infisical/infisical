import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { KmsDataKey, TKmsDataKeyService, TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";

import { InstanceRelayCa, OrgRelayCa } from "../../models/relay-ca";
import { TGatewayStores, TRelayCaStore, TRelayCredentialIssuer, TRelayStore } from "../dependencies";
import { assertRelayHostValid } from "../helpers/relay-host";
import {
  decryptInstanceRelayCaSet,
  decryptOrgRelayCaSet,
  generateInstanceRelayCaKeys,
  generateOrgRelayCaKeys,
  issueRelayClientCredentials,
  issueRelayGatewaySshCredentials,
  issueRelayServerCredentials,
  TInstanceRelayCaSet,
  TRelayCaSet,
  TRelayServerCredentials
} from "./relay-pki";

export type { TRelayServerCredentials } from "./relay-pki";

// A first use that lost the instance race signed its org CA with a discarded instance CA, so it signs again against the
// stored one. The instance row never changes once written, so the second attempt always settles.
const MAX_ORG_CA_ATTEMPTS = 2;

export type TRelayCaService = TRelayCredentialIssuer & {
  // TLS and SSH server credentials for a relay at host: the instance CAs when orgId is null, else the org's.
  issueRelayServerCredentials(input: { host: string; orgId: string | null }): Promise<TRelayServerCredentials>;
};

export class RelayCaService implements TRelayCaService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TGatewayStores>,
    private readonly relayStore: TRelayStore,
    private readonly relayCaStore: TRelayCaStore,
    private readonly kmsRootKeyService: TKmsRootKeyService,
    private readonly kmsDataKeyService: TKmsDataKeyService
  ) {}

  async issueRelayServerCredentials({
    host,
    orgId
  }: {
    host: string;
    orgId: string | null;
  }): Promise<TRelayServerCredentials> {
    const cas = orgId === null ? await this.getInstanceCaSet() : await this.getOrgCaSet(orgId);
    return issueRelayServerCredentials({ host, orgId, cas });
  }

  async getCredentialsForGateway({
    relayName,
    orgId,
    gatewayId,
    gatewayName
  }: {
    relayName: string;
    orgId: string;
    gatewayId: string;
    gatewayName: string;
  }) {
    const relay =
      (await this.relayStore.findByName({ name: relayName, orgId })) ??
      (await this.relayStore.findByName({ name: relayName, orgId: null }));
    if (!relay) {
      throw new EntityNotFoundError({ message: "Relay not found" });
    }

    if (relay.isInstanceRelay()) {
      const credentials = await issueRelayGatewaySshCredentials({
        relayName,
        principals: [gatewayId],
        cas: await this.getInstanceCaSet()
      });
      return { relayHost: relay.host, ...credentials };
    }

    const credentials = await issueRelayGatewaySshCredentials({
      relayName,
      principals: [gatewayId, gatewayName],
      cas: await this.getOrgCaSet(orgId)
    });
    return { relayHost: relay.host, ...credentials };
  }

  // An org relay's certificate comes from the caller's orgId, not the relay's, as legacy did.
  async getCredentialsForClient({
    relayId,
    orgId,
    orgName,
    gatewayId,
    gatewayName,
    duration
  }: {
    relayId: string;
    orgId: string;
    orgName: string;
    gatewayId: string;
    gatewayName: string;
    duration?: number;
  }) {
    const relay = await this.relayStore.findById(relayId);
    if (!relay) {
      throw new EntityNotFoundError({ message: "Relay not found" });
    }

    await assertRelayHostValid(relay.host);

    const cas = relay.isInstanceRelay() ? await this.getInstanceCaSet() : await this.getOrgCaSet(orgId);
    const credentials = await issueRelayClientCredentials({ gatewayId, gatewayName, orgId, orgName, cas, duration });
    return { ...credentials, relayHost: relay.host };
  }

  private async getInstanceCaSet(): Promise<TInstanceRelayCaSet> {
    const decrypt = this.kmsRootKeyService.decryptWithRootKey();
    const existing = await this.relayCaStore.findInstance();
    if (existing) return decryptInstanceRelayCaSet(existing, decrypt);

    const candidate = InstanceRelayCa.create(
      await generateInstanceRelayCaKeys(this.kmsRootKeyService.encryptWithRootKey())
    );
    const stored = await this.transactionRunner.run(async ({ stores }) => {
      await stores.gatewayLocks.instanceRelayCaInit();
      const locked = await stores.relayCaStore.findInstance();
      if (locked) return locked;
      await stores.relayCaStore.insertInstance(candidate);
      return candidate;
    });
    return decryptInstanceRelayCaSet(stored, decrypt);
  }

  private async getOrgCaSet(orgId: string): Promise<TRelayCaSet> {
    const { encryptor, decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    const decryptOrg = (cipherTextBlob: Buffer) => decryptor({ cipherTextBlob });
    const encryptOrg = (plainText: Buffer) => encryptor({ plainText }).cipherTextBlob;

    const existing = await this.relayCaStore.findByOrg(orgId, { readFrom: ReadFrom.Primary });
    if (existing) return decryptOrgRelayCaSet(existing, decryptOrg);

    const stored = await this.createOrgCa(orgId, encryptOrg, await this.relayCaStore.findInstance(), 1);
    return decryptOrgRelayCaSet(stored, decryptOrg);
  }

  // One transaction, locks in the order instance then org. Keys are generated before it opens.
  private async createOrgCa(
    orgId: string,
    encryptOrg: (plainText: Buffer) => Buffer,
    knownInstance: InstanceRelayCa | null,
    attempt: number
  ): Promise<OrgRelayCa> {
    const decryptRoot = this.kmsRootKeyService.decryptWithRootKey();
    const instance =
      knownInstance ??
      InstanceRelayCa.create(await generateInstanceRelayCaKeys(this.kmsRootKeyService.encryptWithRootKey()));
    const candidate = OrgRelayCa.create({
      orgId,
      ...(await generateOrgRelayCaKeys(orgId, decryptInstanceRelayCaSet(instance, decryptRoot), encryptOrg))
    });

    const outcome = await this.transactionRunner.run(async ({ stores }) => {
      await stores.gatewayLocks.instanceRelayCaInit();
      const lockedInstance = await stores.relayCaStore.findInstance();
      if (!lockedInstance) {
        await stores.relayCaStore.insertInstance(instance);
      } else if (!lockedInstance.encryptedOrgRelayPkiCaCertificate.equals(instance.encryptedOrgRelayPkiCaCertificate)) {
        return { signedByStaleInstance: lockedInstance };
      }

      await stores.gatewayLocks.orgRelayCaInit(orgId);
      const lockedOrg = await stores.relayCaStore.findByOrg(orgId);
      if (lockedOrg) return { stored: lockedOrg };
      await stores.relayCaStore.insertOrg(candidate);
      return { stored: candidate };
    });

    if (outcome.stored) return outcome.stored;
    if (attempt >= MAX_ORG_CA_ATTEMPTS) {
      throw new StateConflictError({
        message: "The relay certificate authority changed while it was being created. Try again."
      });
    }
    return this.createOrgCa(orgId, encryptOrg, outcome.signedByStaleInstance, attempt + 1);
  }
}
