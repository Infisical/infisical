import { KmsKeyUsage } from "@app/domains/platform/kms-core/ce/module";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { HmacAlgorithm } from "@app/lib/crypto/hmac";
import { KemAlgorithm } from "@app/lib/crypto/kem";
import { AsymmetricKeyAlgorithm, SigningAlgorithm } from "@app/lib/crypto/sign";
import { OrderByDirection } from "@app/lib/types";

export type TCmekKeyEncryptionAlgorithm = SymmetricKeyAlgorithm | AsymmetricKeyAlgorithm | HmacAlgorithm | KemAlgorithm;

export type TCreateCmekDTO = {
  orgId: string;
  projectId: string;
  name: string;
  description?: string;
  encryptionAlgorithm: TCmekKeyEncryptionAlgorithm;
  keyUsage: KmsKeyUsage;
  isExportable?: boolean;
  hasDeleteProtection?: boolean;
  isPublicKeyPublished?: boolean;
};

export type TUpdabteCmekByIdDTO = {
  keyId: string;
  name?: string;
  isDisabled?: boolean;
  description?: string;
  hasDeleteProtection?: boolean;
  isPublicKeyPublished?: boolean;
};

export type TListCmeksByProjectIdDTO = {
  projectId: string;
  offset?: number;
  limit?: number;
  orderBy?: CmekOrderBy;
  orderDirection?: OrderByDirection;
  search?: string;
};

export type TCmekEncryptDTO = {
  keyId: string;
  plaintext: string;
};

export type TCmekDecryptDTO = {
  keyId: string;
  ciphertext: string;
};

export enum CmekOrderBy {
  Name = "name"
}

export type TCmekListSigningAlgorithmsDTO = {
  keyId: string;
};

export type TCmekGetPublicKeyDTO = {
  keyId: string;
};

export type TCmekGetPrivateKeyDTO = {
  keyId: string;
};

export type TCmekBulkGetPrivateKeysDTO = {
  keyIds: string[];
};

export type TCmekBulkImportKeyEntry = {
  name: string;
  algorithm: TCmekKeyEncryptionAlgorithm;
  keyUsage: KmsKeyUsage;
  keyMaterial: string;
  isExportable?: boolean;
  hasDeleteProtection?: boolean;
};

export type TCmekBulkImportKeysDTO = {
  projectId: string;
  keys: TCmekBulkImportKeyEntry[];
};

export type TCmekBulkImportKeysResult = {
  keys: { id: string; name: string }[];
  errors: { name: string; message: string }[];
  projectId: string;
};

export type TCmekSignDTO = {
  keyId: string;
  data: string;
  signingAlgorithm: SigningAlgorithm;
  isDigest: boolean;
};

export type TCmekVerifyDTO = {
  keyId: string;
  data: string;
  signature: string;
  signingAlgorithm: SigningAlgorithm;
  isDigest: boolean;
};

export type TCmekGenerateMacDTO = {
  keyId: string;
  data: string;
};

export type TCmekVerifyMacDTO = {
  keyId: string;
  data: string;
  mac: string;
};

export type TCmekEncapsulateDTO = {
  keyId: string;
};

export type TCmekDecapsulateDTO = {
  keyId: string;
  ciphertext: string;
};

export type TCmekWrapKeyDTO = {
  keyId: string;
  plaintext: string;
};

export type TCmekUnwrapKeyDTO = {
  keyId: string;
  wrappedKey: string;
};
