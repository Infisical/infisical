import { InstanceEncryptionKey } from "../models/instance-encryption-key";
import { LiveRootKeys } from "../models/live-root-keys";
import { RootKey } from "../models/root-key";
import { RootKeyConfig, RootKeyEncryptionStrategy } from "../models/root-key-config";
import { KmsCoreModule } from "../module";
import { TKmsDataKeyService } from "../services/data-key/service";
import { TKmsCoreHooks } from "../services/dependencies";
import { TKmsKeyService } from "../services/kms-key/service";
import { TKmsRootKeyService } from "../services/root-key/service";
import { InMemoryKmsCoreStores } from "./in-memory-kms-core-stores";
import { rootKeyTestEnv } from "./root-key-fixture";

type TAsync<T> = { [K in keyof T]: T[K] extends (...args: never[]) => Promise<unknown> ? K : never }[keyof T];

// Waits for the in-memory module to load the root key, then calls the real service.
const delegate = <T extends object>(service: Promise<T>, methods: TAsync<T>[]): T =>
  Object.fromEntries(
    methods.map((method) => [
      method,
      async (...args: unknown[]) => {
        const resolved = await service;
        return (resolved[method] as (...input: unknown[]) => unknown).apply(resolved, args);
      }
    ])
  ) as T;

// Real services over in-memory stores with real AES-GCM. Orgs and projects are created the first time a test names
// them. `within` ignores the transaction: a consumer's test hands it a fake one, and there's only one state to join.
export class FakeKmsCore {
  readonly memory = new InMemoryKmsCoreStores();

  readonly kmsDataKeyService: TKmsDataKeyService;

  readonly kmsKeyService: TKmsKeyService;

  readonly kmsRootKeyService: TKmsRootKeyService;

  private readonly rootKey = RootKey.generate();

  private readonly rootKeys = LiveRootKeys.single(this.rootKey);

  constructor({ hooks = {} }: { hooks?: TKmsCoreHooks } = {}) {
    const env = rootKeyTestEnv();
    this.memory.platformRows.autoCreate = true;
    const config = RootKeyConfig.bootstrap({
      encryptedRootKey: InstanceEncryptionKey.fromEnv(env).wrapRootKey(this.rootKey),
      strategy: RootKeyEncryptionStrategy.Software,
      withRotationState: false
    });
    const module = this.memory.rootKeyConfigStore.insert(config).then(() =>
      KmsCoreModule.create({
        transactionRunner: this.memory.transactionRunner,
        stores: this.memory.stores,
        env,
        hooks,
        isFipsEnabled: () => false,
        skipRotationState: true
      })
    );

    const dataKeys = delegate<TKmsDataKeyService>(
      module.then((m) => m.kmsDataKeyService),
      [
        "createCipherPairWithDataKey",
        "getProjectSecretManagerKmsKeyId",
        "getProjectCertificateKmsKeyId",
        "wrapKey",
        "unwrapKey",
        "updateProjectSecretManagerKmsKey",
        "getProjectKeyBackup",
        "loadProjectKeyBackup",
        "deleteProjectKeys"
      ]
    );
    this.kmsDataKeyService = { ...dataKeys, within: () => dataKeys };

    const kmsKeys = delegate<TKmsKeyService>(
      module.then((m) => m.kmsKeyService),
      [
        "generateKmsKey",
        "importKeyMaterial",
        "rotateKmsKey",
        "getKmsById",
        "findKeyById",
        "findPublishedKeyById",
        "findKeys",
        "listProjectKeys",
        "updateKeyAttributes",
        "deleteKey",
        "deleteKeys",
        "countProjectKeysInOrg",
        "getKeyMaterial",
        "getBulkKeyMaterial",
        "encryptWithKmsKey",
        "decryptWithKmsKey",
        "getPublicKey",
        "signWithKmsKey",
        "verifyWithKmsKey",
        "generateMac",
        "verifyMac"
      ]
    );
    this.kmsKeyService = { ...kmsKeys, within: () => kmsKeys };

    this.kmsRootKeyService = {
      ...delegate<TKmsRootKeyService>(
        module.then((m) => m.kmsRootKeyService),
        [
          "listEncryptionStrategies",
          "updateEncryptionStrategy",
          "getRootKey",
          "listRotations",
          "createRotation",
          "createRootKeyRotation",
          "updateKeyName",
          "deleteStagedKey",
          "deleteExpiringKey",
          "removeInactiveKeys"
        ]
      ),
      encryptWithRootKey: () => (plainText: Buffer) => this.rootKeys.encrypt(plainText),
      decryptWithRootKey: () => async (cipherText: Buffer) => this.rootKeys.decrypt(cipherText),
      getCookieSigningKey: () => this.rootKeys.cookieSigningKey()
    };
  }
}
