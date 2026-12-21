import { randomUUID } from "node:crypto";

import { KeyMaterial, KmsKeyUsage, TKmsKeyAlgorithmName } from "./key-material";
import { KmsKeyVersion } from "./kms-key-version";
import { LiveRootKeys } from "./live-root-keys";

export type TInternalKeyMaterialRecord = {
  id: string;
  // Wrapped with the root key. Never leaves the domain.
  encryptedKey: Buffer;
  encryptionAlgorithm: string;
  version: number;
};

export class InternalKeyMaterial {
  private constructor(
    readonly id: string,
    private readonly encryptedKey: Buffer,
    readonly algorithm: TKmsKeyAlgorithmName,
    readonly version: number
  ) {}

  static create(material: KeyMaterial, rootKeys: LiveRootKeys): InternalKeyMaterial {
    return new InternalKeyMaterial(randomUUID(), material.wrap(rootKeys), material.algorithm, 1);
  }

  static restore(record: TInternalKeyMaterialRecord): InternalKeyMaterial {
    return new InternalKeyMaterial(
      record.id,
      record.encryptedKey,
      record.encryptionAlgorithm as TKmsKeyAlgorithmName,
      record.version
    );
  }

  open(rootKeys: LiveRootKeys, usage: KmsKeyUsage): KeyMaterial {
    return KeyMaterial.restore(rootKeys.decrypt(this.encryptedKey), usage, this.algorithm);
  }

  succeededBy(material: KeyMaterial, rootKeys: LiveRootKeys): InternalKeyMaterial {
    return new InternalKeyMaterial(this.id, material.wrap(rootKeys), this.algorithm, this.version + 1);
  }

  // Resealed rather than copied: a copy written during a root key rotation would otherwise keep the previous root key,
  // and its random id can land where the re-encryption walk has already passed.
  archive(rootKeys: LiveRootKeys): KmsKeyVersion {
    return KmsKeyVersion.create({
      internalKmsId: this.id,
      encryptedKey: rootKeys.reseal(this.encryptedKey),
      version: this.version
    });
  }

  toJSON(): TInternalKeyMaterialRecord {
    return {
      id: this.id,
      encryptedKey: this.encryptedKey,
      encryptionAlgorithm: this.algorithm,
      version: this.version
    };
  }
}
