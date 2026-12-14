import { isPkcs11Error, Pkcs11ErrorCode } from "@app/domains/platform/gateway/ce/module";
import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto/cryptography";
import {
  buildCompositePublicKeySpki,
  COMPOSITE_COMBINATIONS,
  CompositeClassicalAlgorithm,
  isCompositeAlgorithm,
  isPqcAlgorithm,
  splitCompositePublicKeySpki
} from "@app/lib/crypto/pqc";
import { bufferToArrayBuffer, ecdsaRawRsToDer, Pkcs11Mechanism } from "@app/lib/csr/pkcs11-algorithm-map";
import { BadRequestError, InternalServerError, NotFoundError } from "@app/lib/errors";
import { asNonSharedBuffer } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";
import { THsmConnectorDALFactory } from "@app/services/hsm-connector/hsm-connector-dal";
import { certKeyAlgorithmToHsmKeyAlgorithm } from "@app/services/hsm-connector/hsm-connector-fns";
import { THsmConnectorServiceFactory } from "@app/services/hsm-connector/hsm-connector-service";

import {
  buildCompositeExternalCaSigner,
  buildHsmCaSigner,
  buildPqcExternalCaSigner,
  caKeyAlgorithmToHsmShape,
  createEphemeralKeyCache
} from "../ca-signer";
import { TExternalCaKeyInput, TExternalCaKeyProvider } from "./ca-key-source-types";

type THsmCaKeySourceDep = {
  hsmConnectorService: Pick<THsmConnectorServiceFactory, "generateKeyPair" | "sign" | "assertAttachPermission">;
  hsmConnectorDAL: Pick<THsmConnectorDALFactory, "findById">;
};

const HSM_COMPOSITE_CLASSICAL_KEYS: Partial<Record<CompositeClassicalAlgorithm, CertKeyAlgorithm>> = {
  [CompositeClassicalAlgorithm.EcdsaP256]: CertKeyAlgorithm.ECDSA_P256,
  [CompositeClassicalAlgorithm.EcdsaP384]: CertKeyAlgorithm.ECDSA_P384
};

const HSM_COMPOSITE_KEY_ALGORITHMS = Object.values(COMPOSITE_COMBINATIONS)
  .filter((combination) => HSM_COMPOSITE_CLASSICAL_KEYS[combination.classical])
  .map((combination) => combination.algorithm);

const getHsmClassicalKeyAlgorithm = (keyAlgorithm: keyof typeof COMPOSITE_COMBINATIONS) => {
  const classicalKeyAlgorithm = HSM_COMPOSITE_CLASSICAL_KEYS[COMPOSITE_COMBINATIONS[keyAlgorithm].classical];
  if (!classicalKeyAlgorithm) {
    throw new BadRequestError({ message: `HSM-backed certificate authorities don't support ${keyAlgorithm} keys` });
  }
  return classicalKeyAlgorithm;
};

const requireHsmConnectorId = (input: TExternalCaKeyInput) => {
  if (!input.hsmConnectorId) {
    throw new BadRequestError({ message: "An HSM Connector is required when the key source is HSM." });
  }
  return input.hsmConnectorId;
};

const POST_QUANTUM_KEY_LABEL_SUFFIX = "-pq";

export const hsmCaKeySourceFactory = ({
  hsmConnectorService,
  hsmConnectorDAL
}: THsmCaKeySourceDep): TExternalCaKeyProvider => {
  const ephemeralKeys = createEphemeralKeyCache();

  const $generateKeyPair = async ({
    hsmConnectorId,
    projectId,
    keyLabel,
    caKeyAlgorithm,
    keyAlgorithm,
    requiresMlDsaContext
  }: {
    hsmConnectorId: string;
    projectId: string;
    keyLabel: string;
    caKeyAlgorithm: CertKeyAlgorithm;
    keyAlgorithm: CertKeyAlgorithm;
    requiresMlDsaContext?: boolean;
  }) => {
    const hsmKeyAlgorithm = certKeyAlgorithmToHsmKeyAlgorithm(keyAlgorithm);
    if (!hsmKeyAlgorithm) {
      throw new BadRequestError({
        message: `Key algorithm "${caKeyAlgorithm}" is not supported for HSM-backed certificate authorities.`
      });
    }
    return hsmConnectorService
      .generateKeyPair({
        connectorId: hsmConnectorId,
        projectId,
        keyLabel,
        keyAlgorithm: hsmKeyAlgorithm,
        requiresMlDsaContext
      })
      .catch((err: unknown) => {
        if (isPqcAlgorithm(keyAlgorithm) && isPkcs11Error(err, Pkcs11ErrorCode.MechanismInvalid)) {
          throw new BadRequestError({
            message: `The HSM Connector's slot does not support ${caKeyAlgorithm} keys. Check that your HSM's PKCS#11 driver supports ML-DSA on this slot.`
          });
        }
        throw err;
      });
  };

  return {
    displayName: "HSM",
    supportedKeyAlgorithms: [
      CertKeyAlgorithm.RSA_2048,
      CertKeyAlgorithm.RSA_4096,
      CertKeyAlgorithm.ECDSA_P256,
      CertKeyAlgorithm.ECDSA_P384,
      CertKeyAlgorithm.ML_DSA_44,
      CertKeyAlgorithm.ML_DSA_65,
      CertKeyAlgorithm.ML_DSA_87,
      ...HSM_COMPOSITE_KEY_ALGORITHMS
    ],

    assertCanUse: async ({ actor, projectId, input }) => {
      await hsmConnectorService.assertAttachPermission(actor, requireHsmConnectorId(input), projectId);
    },

    createKey: async ({ projectId, caName, keyAlgorithm, input }) => {
      const hsmConnectorId = requireHsmConnectorId(input);
      const keyLabel = `ca-${caName}-${alphaNumericNanoId(5)}`;

      if (isCompositeAlgorithm(keyAlgorithm)) {
        const combination = COMPOSITE_COMBINATIONS[keyAlgorithm];
        const mlDsaKey = await $generateKeyPair({
          hsmConnectorId,
          projectId,
          keyLabel: `${keyLabel}${POST_QUANTUM_KEY_LABEL_SUFFIX}`,
          caKeyAlgorithm: keyAlgorithm,
          keyAlgorithm: combination.mlDsa.algorithm,
          requiresMlDsaContext: true
        });
        const classicalKey = await $generateKeyPair({
          hsmConnectorId,
          projectId,
          keyLabel,
          caKeyAlgorithm: keyAlgorithm,
          keyAlgorithm: getHsmClassicalKeyAlgorithm(keyAlgorithm),
          requiresMlDsaContext: true
        }).catch((err: unknown) => {
          logger.warn(
            `Composite CA key generation failed after its ML-DSA key was created on the HSM; remove the orphaned key [hsmConnectorId=${hsmConnectorId}] [keyLabel=${mlDsaKey.keyLabel}] [keyId=${mlDsaKey.keyId}]`
          );
          const classicalKeyLabel = mlDsaKey.keyLabel.slice(0, -POST_QUANTUM_KEY_LABEL_SUFFIX.length);
          const cleanup = `The ML-DSA half of the composite key was already created on the HSM with the label '${mlDsaKey.keyLabel}'. Delete that key on the HSM, and also any key with the label '${classicalKeyLabel}' if the HSM created it, then try again.`;
          if (err instanceof NotFoundError) throw new NotFoundError({ message: `${err.message} ${cleanup}` });
          if (err instanceof BadRequestError)
            throw new BadRequestError({ message: `${err.message} ${cleanup}`, error: err });
          throw new InternalServerError({
            message: `The HSM couldn't create the classical half of the composite key. ${cleanup}`,
            error: err
          });
        });
        return {
          hsmConnectorId,
          externalKeyId: classicalKey.keyLabel,
          hsmKeyId: classicalKey.keyId,
          postQuantumExternalKeyId: mlDsaKey.keyLabel,
          postQuantumHsmKeyId: mlDsaKey.keyId,
          publicKeySpki: buildCompositePublicKeySpki(
            combination,
            mlDsaKey.publicKeySpkiDer,
            classicalKey.publicKeySpkiDer
          )
        };
      }

      const generated = await $generateKeyPair({
        hsmConnectorId,
        projectId,
        keyLabel,
        caKeyAlgorithm: keyAlgorithm,
        keyAlgorithm
      });
      return {
        hsmConnectorId,
        externalKeyId: generated.keyLabel,
        hsmKeyId: generated.keyId,
        publicKeySpki: generated.publicKeySpkiDer
      };
    },

    describeKey: async ({ reference }) => {
      const hsmConnector = reference.hsmConnectorId
        ? await hsmConnectorDAL.findById(reference.hsmConnectorId)
        : undefined;
      return {
        hsmConnectorId: reference.hsmConnectorId ?? undefined,
        hsmConnectorName: hsmConnector?.name,
        hsmKeyLabel: reference.externalKeyId ?? undefined,
        externalKeyId: reference.externalKeyId ?? undefined,
        postQuantumExternalKeyId: reference.postQuantumExternalKeyId ?? undefined
      };
    },

    buildSigner: async ({ projectId, keyAlgorithm, reference, signatureAlgorithm }) => {
      const { hsmConnectorId, externalKeyId: keyLabel, hsmKeyId, publicKeySpki } = reference;
      if (!hsmConnectorId || !keyLabel || !publicKeySpki) {
        throw new BadRequestError({
          message: "HSM-backed CA secret is missing its connector, key label, or public key"
        });
      }

      const hsmSign = (data: Buffer, mechanism: string, isDigest: boolean) =>
        hsmConnectorService.sign({
          connectorId: hsmConnectorId,
          projectId,
          keyLabel,
          keyId: hsmKeyId,
          publicKeySpki,
          mechanism,
          data,
          isDigest
        });

      if (isCompositeAlgorithm(keyAlgorithm)) {
        const { postQuantumExternalKeyId: mlDsaKeyLabel, postQuantumHsmKeyId: mlDsaKeyId } = reference;
        if (!mlDsaKeyLabel) {
          throw new BadRequestError({
            message: "HSM-backed composite CA secret is missing the key label of its ML-DSA key"
          });
        }
        const combination = COMPOSITE_COMBINATIONS[keyAlgorithm];
        const { mechanism } = caKeyAlgorithmToHsmShape(getHsmClassicalKeyAlgorithm(keyAlgorithm));
        const { mlDsaPublicKeySpki, classicalPublicKeySpki } = splitCompositePublicKeySpki(combination, publicKeySpki);

        return buildCompositeExternalCaSigner({
          combination,
          publicKeySpki,
          ephemeralKeys,
          signers: {
            signMlDsa: (messageRepresentative, context) =>
              hsmConnectorService.sign({
                connectorId: hsmConnectorId,
                projectId,
                keyLabel: mlDsaKeyLabel,
                keyId: mlDsaKeyId,
                publicKeySpki: mlDsaPublicKeySpki,
                mechanism: Pkcs11Mechanism.MlDsa,
                data: messageRepresentative,
                isDigest: false,
                context
              }),
            signClassical: async (messageRepresentative) =>
              ecdsaRawRsToDer(
                await hsmConnectorService.sign({
                  connectorId: hsmConnectorId,
                  projectId,
                  keyLabel,
                  keyId: hsmKeyId,
                  publicKeySpki: classicalPublicKeySpki,
                  mechanism,
                  data: messageRepresentative,
                  isDigest: false
                })
              )
          }
        });
      }

      if (isPqcAlgorithm(keyAlgorithm)) {
        return buildPqcExternalCaSigner({
          keyAlgCfg: keyAlgorithmToAlgCfg(keyAlgorithm),
          publicKeySpki,
          ephemeralKeys,
          signTbs: async (tbs) => bufferToArrayBuffer(await hsmSign(tbs, Pkcs11Mechanism.MlDsa, false))
        });
      }

      const caPublicKey = await crypto.nativeCrypto.subtle.importKey(
        "spki",
        asNonSharedBuffer(publicKeySpki),
        caKeyAlgorithmToHsmShape(keyAlgorithm).importParams,
        true,
        ["verify"]
      );

      return buildHsmCaSigner({
        caPublicKey,
        keyAlgorithm,
        signingAlgorithm: signatureAlgorithm,
        sign: hsmSign,
        ephemeralKeys
      });
    }
  };
};
