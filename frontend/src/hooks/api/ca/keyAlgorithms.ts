import {
  certKeyAlgorithms,
  COMPOSITE_KEY_ALGORITHMS,
  isAlgorithmUnavailableInFips,
  isCompositeAlgorithm,
  isPqcAlgorithm
} from "@app/hooks/api/certificates/constants";
import { CertKeyAlgorithm } from "@app/hooks/api/certificates/enums";
import { CertKeySource } from "@app/hooks/api/signers/types";

export const KEY_SOURCE_SUPPORTED_CA_KEY_ALGORITHMS: Partial<
  Record<CertKeySource, readonly CertKeyAlgorithm[]>
> = {
  [CertKeySource.Hsm]: [
    CertKeyAlgorithm.RSA_2048,
    CertKeyAlgorithm.RSA_4096,
    CertKeyAlgorithm.ECDSA_P256,
    CertKeyAlgorithm.ECDSA_P384,
    CertKeyAlgorithm.ML_DSA_44,
    CertKeyAlgorithm.ML_DSA_65,
    CertKeyAlgorithm.ML_DSA_87,
    CertKeyAlgorithm.MLDSA44_ECDSA_P256_SHA256,
    CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
    CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512
  ],
  [CertKeySource.AwsKms]: [
    CertKeyAlgorithm.RSA_2048,
    CertKeyAlgorithm.RSA_3072,
    CertKeyAlgorithm.RSA_4096,
    CertKeyAlgorithm.ECDSA_P256,
    CertKeyAlgorithm.ECDSA_P384,
    CertKeyAlgorithm.ECDSA_P521,
    CertKeyAlgorithm.ML_DSA_44,
    CertKeyAlgorithm.ML_DSA_65,
    CertKeyAlgorithm.ML_DSA_87,
    ...COMPOSITE_KEY_ALGORITHMS
  ]
};

export const isKeyAlgorithmSupportedByKeySource = (
  keySource: CertKeySource,
  keyAlgorithm: CertKeyAlgorithm
) => KEY_SOURCE_SUPPORTED_CA_KEY_ALGORITHMS[keySource]?.includes(keyAlgorithm) ?? true;

export enum CaKeyType {
  Classical = "classical",
  PostQuantum = "post-quantum",
  Composite = "composite"
}

export const CA_KEY_TYPE_LABELS: Record<CaKeyType, string> = {
  [CaKeyType.Classical]: "Classical",
  [CaKeyType.PostQuantum]: "Post-quantum",
  [CaKeyType.Composite]: "Composite"
};

export const CA_KEY_TYPE_DESCRIPTIONS: Record<CaKeyType, string> = {
  [CaKeyType.Classical]: "RSA or ECDSA keys. Every client supports them.",
  [CaKeyType.PostQuantum]: "ML-DSA keys. Clients need ML-DSA support.",
  [CaKeyType.Composite]:
    "ML-DSA paired with a classical key. A signature only counts if both verify. Few clients support composite yet, so check yours before using it."
};

export const getCaKeyType = (keyAlgorithm: CertKeyAlgorithm): CaKeyType => {
  if (isCompositeAlgorithm(keyAlgorithm)) return CaKeyType.Composite;
  if (isPqcAlgorithm(keyAlgorithm)) return CaKeyType.PostQuantum;
  return CaKeyType.Classical;
};

export const getCaKeyAlgorithmOptions = (keySource: CertKeySource, keyType: CaKeyType) =>
  certKeyAlgorithms.filter(
    ({ value }) =>
      getCaKeyType(value) === keyType && isKeyAlgorithmSupportedByKeySource(keySource, value)
  );

export const getPreferredCaKeyAlgorithm = (
  keySource: CertKeySource,
  keyType: CaKeyType,
  fipsEnabled?: boolean
) => {
  const options = getCaKeyAlgorithmOptions(keySource, keyType);
  const available = options.filter(
    ({ value }) => !isAlgorithmUnavailableInFips(value, fipsEnabled)
  );
  const pool = available.length ? available : options;
  return pool.find(({ value }) => value === CertKeyAlgorithm.ECDSA_P384)?.value ?? pool[0].value;
};
