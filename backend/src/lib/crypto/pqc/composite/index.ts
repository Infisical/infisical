export type { TCompositeCombination } from "./composite-algorithms";
export {
  COMPOSITE_COMBINATIONS,
  CompositeClassicalAlgorithm,
  isCompositeAlgorithm,
  ML_DSA_PROFILES
} from "./composite-algorithms";
export type { TCompositeComponentSigners } from "./composite-fns";
export {
  buildCompositePublicKeySpki,
  compositeSign,
  compositeVerify,
  createCompositeSoftwareSigners,
  deriveCompositePublicKey,
  doesCompositePrivateKeyMatch,
  importCompositePrivateKey,
  findCompositeCombinationForSpki,
  generateCompositeKeyPair,
  splitCompositePublicKeySpki
} from "./composite-fns";
