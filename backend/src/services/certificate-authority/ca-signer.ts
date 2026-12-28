import { CertificationRequest } from "@peculiar/asn1-csr";
import { AsnConvert } from "@peculiar/asn1-schema";
import { Certificate, CertificateList } from "@peculiar/asn1-x509";
import * as x509 from "@peculiar/x509";

import { crypto } from "@app/lib/crypto/cryptography";
import { compositeSign, getPqcCrypto, TCompositeCombination, TCompositeComponentSigners } from "@app/lib/crypto/pqc";
import { bufferToArrayBuffer, ecdsaRawRsToDer } from "@app/lib/csr/pkcs11-algorithm-map";
import { BadRequestError } from "@app/lib/errors";
import { asNonSharedBuffer } from "@app/lib/fn";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

// @peculiar/x509's generators require a local CryptoKey, so for CAs whose key lives outside
// Infisical (HSM, AWS KMS) we build the structure with a throwaway key of the matching algorithm,
// then swap in a signature the key holder produces over the TBS bytes (same pattern as
// build-csr-with-external-signer).

type TCertCreateParams = Parameters<typeof x509.X509CertificateGenerator.create>[0];
type TCsrCreateParams = Parameters<typeof x509.Pkcs10CertificateRequestGenerator.create>[0];
type TCrlCreateParams = Parameters<typeof x509.X509CrlGenerator.create>[0];

export type TCaCertificateParams = Omit<TCertCreateParams, "signingKey" | "signingAlgorithm">;
export type TCaCsrParams = Omit<TCsrCreateParams, "keys" | "signingAlgorithm">;
export type TCaCrlParams = Omit<TCrlCreateParams, "signingKey" | "signingAlgorithm">;

export type TCaSigner = {
  caPublicKey: CryptoKey;
  signingAlgorithm: Algorithm;
  createCertificate: (params: TCaCertificateParams) => Promise<x509.X509Certificate>;
  createCsr: (params: TCaCsrParams) => Promise<x509.Pkcs10CertificateRequest>;
  createCrl: (params: TCaCrlParams) => Promise<x509.X509Crl>;
  signTbs: (tbs: Buffer) => Promise<ArrayBuffer>;
};

export type TCaExternalSignFn = (tbs: Buffer, mechanism: string, isDigest: boolean) => Promise<Buffer>;

type TCaHsmShape = {
  mechanism: string;
  isEcdsa: boolean;
  signingAlgorithm: Algorithm;
  keyGenParams: RsaHashedKeyGenParams | EcKeyGenParams;
  importParams: RsaHashedImportParams | EcKeyImportParams;
};

const RSA_PUBLIC_EXPONENT = new Uint8Array([1, 0, 1]);

export const caKeyAlgorithmToHsmShape = (keyAlgorithm: CertKeyAlgorithm | string): TCaHsmShape => {
  switch (keyAlgorithm) {
    case CertKeyAlgorithm.RSA_2048:
      return {
        mechanism: "CKM_SHA256_RSA_PKCS",
        isEcdsa: false,
        signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as Algorithm,
        keyGenParams: {
          name: "RSASSA-PKCS1-v1_5",
          hash: "SHA-256",
          publicExponent: RSA_PUBLIC_EXPONENT,
          modulusLength: 2048
        },
        importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
      };
    case CertKeyAlgorithm.RSA_4096:
      // SHA-256 (not SHA-384) to match keyAlgorithmToAlgCfg, so RSA_4096 signs identically to local CAs.
      return {
        mechanism: "CKM_SHA256_RSA_PKCS",
        isEcdsa: false,
        signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as Algorithm,
        keyGenParams: {
          name: "RSASSA-PKCS1-v1_5",
          hash: "SHA-256",
          publicExponent: RSA_PUBLIC_EXPONENT,
          modulusLength: 4096
        },
        importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }
      };
    case CertKeyAlgorithm.ECDSA_P256:
      return {
        mechanism: "CKM_ECDSA_SHA256",
        isEcdsa: true,
        signingAlgorithm: { name: "ECDSA", hash: "SHA-256" } as Algorithm,
        keyGenParams: { name: "ECDSA", namedCurve: "P-256" },
        importParams: { name: "ECDSA", namedCurve: "P-256" }
      };
    case CertKeyAlgorithm.ECDSA_P384:
      return {
        mechanism: "CKM_ECDSA_SHA384",
        isEcdsa: true,
        signingAlgorithm: { name: "ECDSA", hash: "SHA-384" } as Algorithm,
        keyGenParams: { name: "ECDSA", namedCurve: "P-384" },
        importParams: { name: "ECDSA", namedCurve: "P-384" }
      };
    default:
      throw new BadRequestError({
        message: `Key algorithm "${keyAlgorithm}" is not supported for HSM-backed certificate authorities.`
      });
  }
};

export const buildLocalCaSigner = ({
  privateKey,
  publicKey,
  signingAlgorithm
}: {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  signingAlgorithm: Algorithm;
}): TCaSigner => ({
  caPublicKey: publicKey,
  signingAlgorithm,
  createCertificate: (params) =>
    x509.X509CertificateGenerator.create({ ...params, signingKey: privateKey, signingAlgorithm }),
  createCsr: (params) =>
    x509.Pkcs10CertificateRequestGenerator.create({
      ...params,
      keys: { privateKey, publicKey },
      signingAlgorithm
    }),
  createCrl: (params) => x509.X509CrlGenerator.create({ ...params, signingKey: privateKey, signingAlgorithm }),
  signTbs: async (tbs) => {
    const signature = await x509.cryptoProvider
      .get()
      .subtle.sign(signingAlgorithm, privateKey, bufferToArrayBuffer(tbs));
    if (signingAlgorithm.name !== "ECDSA") return signature;
    return bufferToArrayBuffer(ecdsaRawRsToDer(Buffer.from(signature)));
  }
});

const HSM_MECHANISM_BY_HASH: Record<"rsa" | "ecdsa", Record<string, string>> = {
  rsa: {
    "SHA-256": "CKM_SHA256_RSA_PKCS",
    "SHA-384": "CKM_SHA384_RSA_PKCS",
    "SHA-512": "CKM_SHA512_RSA_PKCS"
  },
  ecdsa: {
    "SHA-256": "CKM_ECDSA_SHA256",
    "SHA-384": "CKM_ECDSA_SHA384",
    "SHA-512": "CKM_ECDSA_SHA512"
  }
};

export type TEphemeralKeyCache = (
  keyGenParams: Algorithm,
  generate: () => Promise<CryptoKeyPair>
) => Promise<CryptoKeyPair>;

export const createEphemeralKeyCache = (): TEphemeralKeyCache => {
  const keyPairs = new Map<string, Promise<CryptoKeyPair>>();
  return (keyGenParams, generate) => {
    const cacheKey = JSON.stringify(keyGenParams);
    const cached = keyPairs.get(cacheKey);
    if (cached) return cached;

    const keyPair = generate();
    keyPairs.set(cacheKey, keyPair);
    keyPair.catch(() => keyPairs.delete(cacheKey));
    return keyPair;
  };
};

export const algorithmHashName = (alg: Algorithm): string | undefined => {
  const { hash } = alg as { hash?: string | { name?: string } };
  return typeof hash === "string" ? hash : hash?.name;
};

export const buildExternalCaSigner = ({
  caPublicKey,
  signingAlgorithm,
  generateEphemeralKey,
  signTbs
}: {
  caPublicKey: CryptoKey;
  signingAlgorithm: Algorithm;
  generateEphemeralKey: () => Promise<CryptoKeyPair>;
  signTbs: (tbs: Buffer) => Promise<ArrayBuffer>;
}): TCaSigner => ({
  caPublicKey,
  signingAlgorithm,
  createCertificate: async (params) => {
    const ephemeral = await generateEphemeralKey();
    const built = await x509.X509CertificateGenerator.create({
      ...params,
      signingKey: ephemeral.privateKey,
      signingAlgorithm
    });
    const cert = AsnConvert.parse(built.rawData, Certificate);
    cert.signatureValue = await signTbs(Buffer.from(AsnConvert.serialize(cert.tbsCertificate)));
    return new x509.X509Certificate(AsnConvert.serialize(cert));
  },
  createCsr: async (params) => {
    const ephemeral = await generateEphemeralKey();
    const built = await x509.Pkcs10CertificateRequestGenerator.create({
      ...params,
      keys: { privateKey: ephemeral.privateKey, publicKey: caPublicKey },
      signingAlgorithm
    });
    const csr = AsnConvert.parse(built.rawData, CertificationRequest);
    csr.signature = await signTbs(Buffer.from(AsnConvert.serialize(csr.certificationRequestInfo)));
    return new x509.Pkcs10CertificateRequest(AsnConvert.serialize(csr));
  },
  createCrl: async (params) => {
    const ephemeral = await generateEphemeralKey();
    const built = await x509.X509CrlGenerator.create({
      ...params,
      signingKey: ephemeral.privateKey,
      signingAlgorithm
    });
    const crl = AsnConvert.parse(built.rawData, CertificateList);
    crl.signature = await signTbs(Buffer.from(AsnConvert.serialize(crl.tbsCertList)));
    return new x509.X509Crl(AsnConvert.serialize(crl));
  },
  signTbs
});

export const buildPqcExternalCaSigner = async ({
  keyAlgCfg,
  publicKeySpki,
  ephemeralKeys,
  signTbs
}: {
  keyAlgCfg: Algorithm;
  publicKeySpki: Buffer;
  ephemeralKeys: TEphemeralKeyCache;
  signTbs: (tbs: Buffer) => Promise<ArrayBuffer>;
}): Promise<TCaSigner> => {
  const pqcCrypto = getPqcCrypto();
  const caPublicKey = await pqcCrypto.subtle.importKey("spki", asNonSharedBuffer(publicKeySpki), keyAlgCfg, true, [
    "verify"
  ]);
  return buildExternalCaSigner({
    caPublicKey,
    signingAlgorithm: keyAlgCfg,
    generateEphemeralKey: () =>
      ephemeralKeys(keyAlgCfg, () =>
        pqcCrypto.subtle.generateKey(keyAlgCfg as RsaHashedKeyGenParams, true, ["sign", "verify"])
      ),
    signTbs
  });
};

export const buildCompositeExternalCaSigner = ({
  combination,
  publicKeySpki,
  ephemeralKeys,
  signers
}: {
  combination: TCompositeCombination;
  publicKeySpki: Buffer;
  ephemeralKeys: TEphemeralKeyCache;
  signers: TCompositeComponentSigners;
}): Promise<TCaSigner> =>
  buildPqcExternalCaSigner({
    keyAlgCfg: { name: combination.algorithm },
    publicKeySpki,
    ephemeralKeys,
    signTbs: async (tbs) => bufferToArrayBuffer(await compositeSign(combination, tbs, signers))
  });

export const buildHsmCaSigner = ({
  caPublicKey,
  keyAlgorithm,
  signingAlgorithm,
  sign,
  ephemeralKeys
}: {
  caPublicKey: CryptoKey;
  keyAlgorithm: CertKeyAlgorithm | string;
  signingAlgorithm?: Algorithm;
  sign: TCaExternalSignFn;
  ephemeralKeys: TEphemeralKeyCache;
}): TCaSigner => {
  const shape = caKeyAlgorithmToHsmShape(keyAlgorithm);

  let { mechanism } = shape;
  let certSigningAlgorithm = shape.signingAlgorithm;
  let { keyGenParams } = shape;
  if (signingAlgorithm) {
    const hash = algorithmHashName(signingAlgorithm);
    const mapped = HSM_MECHANISM_BY_HASH[shape.isEcdsa ? "ecdsa" : "rsa"][hash ?? ""];
    if (!mapped) {
      throw new BadRequestError({
        message: `Signature hash "${hash}" is not supported for HSM-backed certificate authorities.`
      });
    }
    mechanism = mapped;
    certSigningAlgorithm = { name: shape.signingAlgorithm.name, hash } as Algorithm;
    // @peculiar derives the RSA certificate's signature OID from the ephemeral key's hash, so it
    // must match the chosen mechanism or the OID and signature disagree. ECDSA takes the hash from
    // signingAlgorithm directly, so its key params (curve only) are left untouched.
    if (!shape.isEcdsa) {
      keyGenParams = { ...(shape.keyGenParams as RsaHashedKeyGenParams), hash } as RsaHashedKeyGenParams;
    }
  }

  const signTbs = async (tbs: Buffer): Promise<ArrayBuffer> => {
    // isDigest=false: the HSM hashes via its *_SHA<NN>_* mechanism, so we hand it the raw TBS.
    let signature = await sign(tbs, mechanism, false);
    if (shape.isEcdsa) signature = ecdsaRawRsToDer(signature);
    return bufferToArrayBuffer(signature);
  };

  return buildExternalCaSigner({
    caPublicKey,
    signingAlgorithm: certSigningAlgorithm,
    generateEphemeralKey: () =>
      ephemeralKeys(keyGenParams, () =>
        crypto.nativeCrypto.subtle.generateKey(keyGenParams as RsaHashedKeyGenParams, true, ["sign", "verify"])
      ),
    signTbs
  });
};
