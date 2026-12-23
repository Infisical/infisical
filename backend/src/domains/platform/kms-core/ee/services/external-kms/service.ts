import { KMSServiceException } from "@aws-sdk/client-kms";
import { STSServiceException } from "@aws-sdk/client-sts";

import { ReadFrom } from "@app/domains/lib/data-access";
import {
  RuleViolationError,
  ExternalSystemError,
  EntityNotFoundError,
  StateConflictError
} from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import {
  ExternalKmsAwsSchema,
  ExternalKmsAzureSchema,
  ExternalKmsGcpSchema,
  KmsProviders,
  TExternalKmsAwsSchema,
  TExternalKmsAzureSchema,
  TExternalKmsGcpSchema,
  TExternalKmsInputSchema,
  TExternalKmsInputUpdateSchema
} from "@app/ee/services/external-kms/providers/model";

import { TCipherPair } from "../../../ce/models/data-key";
import { KmsKey } from "../../../ce/models/kms-key";
import { KmsDataKey, TKmsDataKeyService } from "../../../ce/services/data-key/service";
import {
  TCreateExternalKmsInput,
  TExternalKmsDetails,
  TExternalKmsService,
  TExternalKmsSummary,
  TKmsCoreStores,
  TUpdateExternalKmsInput
} from "../../../ce/services/dependencies";
import { AwsProviderInputs, ExternalKmsProviderInputsVersion } from "../../models/aws-provider-inputs";
import { TExternalKmsProviders } from "../dependencies";
import { assertAwsInputsAllowed } from "../helpers/assert-aws-inputs-allowed";
import { openProviderInputs, providerError, TProviderInput } from "../helpers/provider-inputs";

const notFound = (kmsId: string) => new EntityNotFoundError({ message: `External KMS with ID '${kmsId}' not found` });

// Provider inputs are validated against the provider before anything is stored, and encrypted with the org data key,
// which is why this is built after KMS Core. No permission or plan checks: the caller owns those.
export class ExternalKmsService implements TExternalKmsService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TKmsCoreStores>,
    private readonly stores: TKmsCoreStores,
    private readonly providers: TExternalKmsProviders,
    private readonly kmsDataKeyService: TKmsDataKeyService
  ) {}

  async create({ orgId, name, description, provider, countCap }: TCreateExternalKmsInput) {
    // Must run before validateNew: with no key ID it creates a KMS key in the customer's AWS account.
    if (countCap) {
      countCap.assertWithin(
        await this.stores.kmsKeyStore.countExternalInOrgTree(countCap.rootOrgId, { readFrom: ReadFrom.Primary })
      );
    }
    const providerInput = await this.validateNew(provider as TExternalKmsInputSchema, orgId);
    const orgCipher = await this.orgCipher(orgId);
    const { cipherTextBlob } = orgCipher.encryptor({ plainText: Buffer.from(JSON.stringify(providerInput)) });
    const key = KmsKey.createExternal({
      orgId,
      name,
      description,
      provider: provider.type,
      encryptedProviderInputs: cipherTextBlob,
      providerInputsVersion: ExternalKmsProviderInputsVersion.OrgBoundExternalId
    });
    await this.transactionRunner.run(async ({ stores }) => {
      await stores.kmsKeyStore.insert(key);
    });
    return ExternalKmsService.details(key, providerInput);
  }

  // Provider inputs are checked against the provider outside the transaction, so they are written only if the stored
  // ones are still the ones that were checked, and an Azure vault change only if projects still hold the checked
  // keys. The external ID check runs again under the lock because the project or organization it looks up may have
  // been created meanwhile.
  async update(kmsId: string, { name, description, provider }: TUpdateExternalKmsInput) {
    const { key, orgCipher } = await this.requireExternal(kmsId);
    let providerInput = ExternalKmsService.openInputs(key, orgCipher);
    let replacement:
      | { encrypted: Buffer; version: number; awsInputs: AwsProviderInputs | null; provenProjectKeys?: Buffer[] }
      | undefined;
    if (provider) {
      const validated = await this.validateUpdate(provider as TExternalKmsInputUpdateSchema, key, providerInput);
      providerInput = validated.inputs;
      replacement = {
        encrypted: orgCipher.encryptor({ plainText: Buffer.from(JSON.stringify(providerInput)) }).cipherTextBlob,
        version: validated.version,
        awsInputs: validated.awsInputs,
        provenProjectKeys: validated.provenProjectKeys
      };
    }

    const updated = await this.transactionRunner.run(async ({ stores }) => {
      const current = await stores.kmsKeyStore.findForUpdate(key.id);
      if (!current?.isExternal) throw notFound(key.id);
      if (name) current.rename(name);
      if ((name || description) && description !== undefined) current.describe(description);
      if (replacement?.awsInputs) await assertAwsInputsAllowed(replacement.awsInputs, stores);
      if (replacement?.provenProjectKeys) {
        // Under the key's row lock, which a project takes before it stores a data key this key wrapped.
        const proven = new Set(replacement.provenProjectKeys.map((blob) => blob.toString("base64")));
        const held = await stores.projectKeyStore.findWrappedDataKeys(key.id);
        if (!held.every((blob) => proven.has(blob.toString("base64")))) {
          throw new StateConflictError({
            message:
              "A project started to use this external KMS while Infisical checked the new vault, so the vault was left unchanged. Try again."
          });
        }
      }
      if (replacement) current.replaceProviderInputs(replacement.encrypted, replacement.version, key);
      await stores.kmsKeyStore.save(current);
      return current;
    });
    return ExternalKmsService.details(updated, providerInput);
  }

  async delete(kmsId: string) {
    const { key, orgCipher } = await this.requireExternal(kmsId);
    const providerInput = ExternalKmsService.openInputs(key, orgCipher);
    await this.transactionRunner.run(({ stores }) => stores.kmsKeyStore.delete(key.id));
    return ExternalKmsService.details(key, providerInput);
  }

  async getById(kmsId: string) {
    const { key, orgCipher } = await this.requireExternal(kmsId);
    return ExternalKmsService.details(key, ExternalKmsService.openInputs(key, orgCipher));
  }

  async getByName(orgId: string, name: string) {
    const [key] = await this.stores.kmsKeyStore.find({ orgId, name });
    if (!key?.isExternal) throw new EntityNotFoundError({ message: `External KMS with name '${name}' not found` });
    const orgCipher = await this.orgCipher(orgId);
    return ExternalKmsService.details(key, ExternalKmsService.openInputs(key, orgCipher));
  }

  async list(orgId: string): Promise<TExternalKmsSummary[]> {
    const keys = await this.stores.kmsKeyStore.find({ orgId, isExternal: true });
    return keys.map((key) => ({ ...key.columns(), externalKms: ExternalKmsService.statusOf(key) }));
  }

  async fetchGcpKeys({
    credential,
    gcpRegion
  }: {
    credential: unknown;
    gcpRegion: string;
  }): Promise<{ keys: string[] }> {
    const client = await this.providers.gcp({
      inputs: { credential: credential as TExternalKmsGcpSchema["credential"], gcpRegion, keyName: "" }
    });
    return ExternalKmsService.withClient(client, "GCP", "Failed to fetch GCP keys", () => client.getKeysList());
  }

  private orgCipher(orgId: string): Promise<TCipherPair> {
    return this.kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });
  }

  private async requireExternal(kmsId: string) {
    const key = await this.stores.kmsKeyStore.findById(kmsId);
    if (!key?.isExternal) throw notFound(kmsId);
    return { key, orgCipher: await this.orgCipher(key.orgId) };
  }

  // AWS may create a key and return its id in the inputs.
  private async validateNew(provider: TExternalKmsInputSchema, orgId: string): Promise<TProviderInput> {
    switch (provider.type) {
      case KmsProviders.Aws: {
        const awsInputs = AwsProviderInputs.create({ orgId, inputs: provider.inputs });
        const client = await this.providers.aws({ inputs: awsInputs.toProviderInputs() }).catch((error) => {
          if (error instanceof STSServiceException || error instanceof KMSServiceException) {
            throw new ExternalSystemError({
              message: error.message ? `AWS error: ${error.message}` : "Failed to connect to AWS KMS"
            });
          }
          throw error;
        });
        return ExternalKmsService.withClient(client, "AWS", "Failed to validate AWS connection", async () => {
          const inputs = await client.generateInputKmsKey();
          await client.validateConnection();
          return inputs;
        });
      }
      case KmsProviders.Gcp: {
        const client = await this.providers.gcp({ inputs: provider.inputs });
        return ExternalKmsService.withClient(client, "GCP", "Failed to validate GCP connection", async () => {
          await client.validateConnection();
          return provider.inputs;
        });
      }
      case KmsProviders.Azure: {
        // What is stored is what was checked: the parsed inputs, vault URL normalized.
        const inputs = ExternalKmsAzureSchema.parse(provider.inputs);
        const client = await this.providers.azure({ inputs });
        return ExternalKmsService.withClient(client, "Azure", "Failed to validate Azure connection", async () => {
          await client.validateConnection();
          return inputs;
        });
      }
      default: {
        const unhandled: never = provider;
        throw new RuleViolationError({
          message: `external kms provided is invalid: ${String((unhandled as { type?: unknown }).type)}`
        });
      }
    }
  }

  private async validateUpdate(
    provider: TExternalKmsInputUpdateSchema,
    key: KmsKey,
    current: TProviderInput
  ): Promise<{
    inputs: TProviderInput;
    version: number;
    awsInputs: AwsProviderInputs | null;
    provenProjectKeys?: Buffer[];
  }> {
    const currentVersion = ExternalKmsService.inputsVersionOf(key);
    // Before anything is parsed: each arm reads the stored inputs with its own provider's schema, and inputs of one
    // provider must never be saved on a key of another.
    const storedProvider = key.externalRef()?.provider;
    if (provider.type !== storedProvider) {
      throw new RuleViolationError({
        message: `KMS provider mismatch. Expected ${provider.type}, got ${String(storedProvider)}`
      });
    }
    switch (provider.type) {
      case KmsProviders.Aws: {
        const stored = AwsProviderInputs.restore({
          orgId: key.orgId,
          inputs: ExternalKmsAwsSchema.parse(current),
          version: currentVersion
        });
        const awsInputs = stored.withChanges(ExternalKmsAwsSchema.parse({ ...stored.inputs, ...provider.inputs }));
        // Before AssumeRole: sending another organization's external ID is the call this check exists to stop.
        await assertAwsInputsAllowed(awsInputs, this.stores);
        const client = await this.providers.aws({ inputs: awsInputs.toProviderInputs() });
        return ExternalKmsService.withClient(client, "AWS", "Failed to validate AWS connection", async () => {
          await client.validateConnection();
          return { inputs: awsInputs.inputs, version: awsInputs.version, awsInputs };
        });
      }
      case KmsProviders.Gcp: {
        const inputs = { ...ExternalKmsGcpSchema.parse(current), ...provider.inputs };
        const client = await this.providers.gcp({ inputs });
        return ExternalKmsService.withClient(client, "GCP", "Failed to validate GCP connection", async () => {
          await client.validateConnection();
          return { inputs, version: currentVersion, awsInputs: null };
        });
      }
      case KmsProviders.Azure:
        return this.validateAzureUpdate(provider.inputs, key, current, currentVersion);
      default: {
        const unhandled: never = provider;
        throw new RuleViolationError({
          message: `external kms provided is invalid: ${String((unhandled as { type?: unknown }).type)}`
        });
      }
    }
  }

  // An Azure key's wrapped project keys name only the key version that wrapped them, so the key name can never
  // change, and a vault can only change to one that holds the same key (restored there from a backup).
  private async validateAzureUpdate(
    changes: Partial<TExternalKmsAzureSchema> | undefined,
    key: KmsKey,
    current: TProviderInput,
    currentVersion: number
  ): Promise<{ inputs: TProviderInput; version: number; awsInputs: null; provenProjectKeys?: Buffer[] }> {
    const stored = ExternalKmsAzureSchema.parse(current);
    const unchanged = { inputs: stored, version: currentVersion, awsInputs: null };
    // A rename or a new description: Azure being down or a credential having expired must not block it.
    if (!changes || Object.values(changes).every((value) => value === undefined)) return unchanged;

    const merged = ExternalKmsAzureSchema.parse({ ...stored, ...changes });
    if (merged.keyName.toLowerCase() !== stored.keyName.toLowerCase()) {
      throw new RuleViolationError({
        message: `The key of an Azure Key Vault KMS can't be changed, because projects are encrypted with key '${stored.keyName}'. To use another key, add a new external KMS and switch each project to it.`
      });
    }
    const inputs = { ...merged, keyName: stored.keyName };
    const vaultChanged = inputs.vaultBaseUrl !== stored.vaultBaseUrl;
    if (vaultChanged && !changes.credential) {
      throw new RuleViolationError({
        message:
          "To change the vault of an Azure Key Vault KMS, send the credential, client secret included, in the same request."
      });
    }

    // What has to keep working is opening the keys projects already hold. Proven on one of them when there is one,
    // even if the key's current version has expired and can no longer wrap: replacing an expired client secret must
    // not wait for a key rotation. Another vault is proven on all of them, because one restored from a backup lacks
    // the key versions made after it. With no project on the key yet, a wrap and unwrap decides, as on create.
    const wrappedProjectKeys = await this.stores.projectKeyStore.findWrappedDataKeys(key.id, {
      readFrom: ReadFrom.Primary
    });
    const client = await this.providers.azure({ inputs });
    return ExternalKmsService.withClient(client, "Azure", "Failed to validate Azure connection", async () => {
      if (wrappedProjectKeys.length) {
        await client.validateUnwrap(vaultChanged ? wrappedProjectKeys : wrappedProjectKeys.slice(0, 1));
      } else await client.validateConnection();
      // Another vault was proven on these and no others, so the save checks that projects still hold no others.
      return {
        inputs,
        version: currentVersion,
        awsInputs: null,
        provenProjectKeys: vaultChanged ? wrappedProjectKeys : undefined
      };
    });
  }

  // Words a provider failure for the user and always releases the client.
  private static async withClient<T>(
    client: { cleanup(): Promise<void> },
    provider: string,
    fallback: string,
    work: () => Promise<T>
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw providerError(provider, error, fallback);
    } finally {
      await client.cleanup();
    }
  }

  private static openInputs(key: KmsKey, orgCipher: TCipherPair): TProviderInput {
    const ref = key.externalRef();
    if (!ref) throw notFound(key.id);
    return openProviderInputs(ref, orgCipher).inputs;
  }

  private static statusOf(key: KmsKey) {
    const status = key.externalStatus();
    if (!status) throw notFound(key.id);
    return status;
  }

  private static inputsVersionOf(key: KmsKey) {
    const ref = key.externalRef();
    if (!ref) throw notFound(key.id);
    return ref.providerInputsVersion;
  }

  private static details(key: KmsKey, providerInput: TProviderInput): TExternalKmsDetails {
    const ref = key.externalRef();
    if (!ref) throw notFound(key.id);
    return {
      ...key.columns(),
      external: {
        ...ExternalKmsService.statusOf(key),
        kmsKeyId: key.id,
        providerInput: providerInput as unknown as Record<string, unknown>,
        hasLegacyExternalId:
          ref.provider === KmsProviders.Aws &&
          AwsProviderInputs.restore({
            orgId: key.orgId,
            inputs: providerInput as TExternalKmsAwsSchema,
            version: ref.providerInputsVersion
          }).hasLegacyExternalId()
      }
    };
  }
}
