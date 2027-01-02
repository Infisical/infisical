// Regenerates vectors.json from the TypeScript implementation:
// the script has to sit inside backend/ for its imports to resolve, so copy it there for the run:
//   cp gen_vectors.ts ../../../../../../backend/src/gen_vectors.tmp.ts
//   (cd ../../../../../../backend && npx tsx src/gen_vectors.tmp.ts "$OLDPWD/vectors.json"; rm src/gen_vectors.tmp.ts)
// Every key below is a throwaway test fixture.
import nodeCrypto from "node:crypto";
import { writeFileSync } from "node:fs";

import argon2 from "argon2";
import bcrypt from "bcrypt";
import jsrp from "jsrp";

import { getBase64SizeInBytes, isBase64 } from "@app/lib/base64";
import { buildSecretBlindIndexFromName } from "@app/lib/crypto/encryption";
import { deriveSecretValueBlindIndexKey, generateSecretValueBlindIndex } from "@app/lib/crypto/blind-index";
import { generateCacheKeyFromBuffer, generateCacheKeyFromData } from "@app/lib/crypto/cache";
import { deriveCookieSigningKey } from "@app/lib/crypto/cookie-signing-key";
import { crypto, SymmetricKeySize } from "@app/lib/crypto/cryptography";
import { asymmetricFipsValidated } from "@app/lib/crypto/cryptography/asymmetric-fips";
import { hasherFipsValidated } from "@app/lib/crypto/cryptography/hash-fips";
import { hashtext, pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";
import { HmacAlgorithm, hmacService } from "@app/lib/crypto/hmac";
import { initLogger } from "@app/lib/logger";
import { publicKeyToJwk, isJwkKeyAlgorithm } from "@app/lib/crypto/sign/jwk";
import { getSigningAlgorithmsForKeyAlgorithm, signingService } from "@app/lib/crypto/sign/signing";
import { AsymmetricKeyAlgorithm } from "@app/lib/crypto/sign/types";
import { verifyPqcOpenSSLAvailability } from "@app/lib/crypto/pqc/pqc-openssl";
import { decryptIntegrationAuths } from "@app/lib/crypto/secret-encryption";
import { rsaOaepDecrypt, rsaPkcs1Encrypt, rsaSign } from "@app/lib/crypto/rsa";
import { generateSrpServerKey, generateUserSrpKeys, srpCheckClientProof } from "@app/lib/crypto/srp";

const main = async () => {
  initLogger();
  await crypto.initialize(async () => false);

  // ML-DSA vectors need PQC_OPENSSL_BIN_PATH / PQC_OPENSSL_LIB_PATH to point at an OpenSSL 3.5+ build.
  const pqcAvailable = await verifyPqcOpenSSLAvailability();
  const signData = Buffer.from("cross-language payload");
  const signVectors = [];
  for (const keyAlgorithm of Object.values(AsymmetricKeyAlgorithm)) {
    if (keyAlgorithm.startsWith("ML_DSA") && !pqcAvailable) continue;
    const service = signingService(keyAlgorithm);
    const privateKey = Buffer.from(await service.generateAsymmetricPrivateKey());
    const publicKey = await service.getPublicKeyFromPrivateKey(privateKey);
    const jwk = isJwkKeyAlgorithm(keyAlgorithm) ? publicKeyToJwk({ publicKey, keyAlgorithm, kid: "key-1" }) : null;
    for (const signingAlgorithm of getSigningAlgorithmsForKeyAlgorithm(keyAlgorithm)) {
      const digestName = /SHA_(\d+)$/.exec(signingAlgorithm)?.[1];
      const inputs = [{ data: signData, isDigest: false }];
      if (digestName && !signingAlgorithm.includes("PSS")) {
        inputs.push({ data: nodeCrypto.createHash(`sha${digestName}`).update(signData).digest(), isDigest: true });
      }
      for (const { data, isDigest } of inputs) {
        const signature = await service.sign(data, privateKey, signingAlgorithm, isDigest);
        if (!(await service.verify(data, signature, publicKey, signingAlgorithm, isDigest))) {
          throw new Error(`TS rejected its own ${keyAlgorithm}/${signingAlgorithm} signature`);
        }
        signVectors.push({
          keyAlgorithm,
          signingAlgorithm,
          privateKey: privateKey.toString("base64"),
          publicKey: publicKey.toString("base64"),
          data: data.toString("base64"),
          signature: signature.toString("base64"),
          isDigest,
          jwk
        });
      }
    }
  }

  const memberKeys = await crypto.encryption().asymmetric().generateKeyPair();
  const senderKeys = await crypto.encryption().asymmetric().generateKeyPair();
  const projectKey = nodeCrypto.randomBytes(16).toString("hex");
  const sealedProjectKey = crypto.encryption().asymmetric().encrypt(projectKey, memberKeys.publicKey, senderKeys.privateKey);
  const encryptField = (value: string) =>
    crypto.encryption().symmetric().encrypt({ plaintext: value, key: projectKey, keySize: SymmetricKeySize.Bits128 });
  const accessField = encryptField("access-token ✓");
  const accessIdField = encryptField("AKIAEXAMPLE");
  const integrationAuthRow = {
    id: "00000000-0000-4000-8000-000000000001",
    accessCiphertext: accessField.ciphertext,
    accessIV: accessField.iv,
    accessTag: accessField.tag,
    accessIdCiphertext: accessIdField.ciphertext,
    accessIdIV: accessIdField.iv,
    accessIdTag: accessIdField.tag
  };
  const latestKey = {
    encryptedKey: sealedProjectKey.ciphertext,
    nonce: sealedProjectKey.nonce,
    sender: { publicKey: senderKeys.publicKey }
  };
  const [decryptedIntegrationAuth] = decryptIntegrationAuths(
    [integrationAuthRow as never],
    memberKeys.privateKey,
    latestKey as never
  );

  const base64Key = Buffer.alloc(32, 7).toString("base64");
  const textKey = "0123456789abcdef0123456789abcdef";
  const plaintext = "héllo wörld ✓ secret";
  const sym = crypto.encryption().symmetric();

  const naclAlice = await crypto.encryption().asymmetric().generateKeyPair();
  const naclBob = await crypto.encryption().asymmetric().generateKeyPair();
  const fipsAsym = asymmetricFipsValidated();
  const fipsAlice = await fipsAsym.generateKeyPair();
  const fipsBob = await fipsAsym.generateKeyPair();

  const kmsDataKey = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
  const blindIndexKey = await deriveSecretValueBlindIndexKey(kmsDataKey);

  const blindSalt = Buffer.alloc(16, 3).toString("base64");
  const encSaltRoot = sym.encrypt({ plaintext: blindSalt, key: base64Key, keySize: SymmetricKeySize.Bits256 });
  const encSaltText = sym.encrypt({ plaintext: blindSalt, key: textKey, keySize: SymmetricKeySize.Bits128 });

  // SRP: a jsrp client logs in against the TS server helpers.
  const email = "user@example.com";
  const password = "correct horse battery staple";
  const userKeys = await generateUserSrpKeys(email, password);
  const serverKey = await generateSrpServerKey(userKeys.salt, userKeys.verifier);
  const client = new jsrp.client();
  await new Promise((resolve) => {
    client.init({ username: email, password }, () => resolve(null));
  });
  client.setSalt(userKeys.salt);
  client.setServerPublicKey(serverKey.pubKey);
  const clientPublicKey = client.getPublicKey();
  const clientProof = client.getProof();
  const proofAccepted = await srpCheckClientProof(
    userKeys.salt,
    userKeys.verifier,
    serverKey.privateKey,
    clientPublicKey,
    clientProof
  );

  const v1Password = "hunter2-password";
  const v1Key = v1Password.padStart(32, "0");
  const v1Private = sym.encrypt({ plaintext: naclAlice.privateKey, key: v1Key, keySize: SymmetricKeySize.Bits128 });

  const rsa = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rsaPrivateDer = rsa.privateKey.export({ type: "pkcs8", format: "der" });
  const rsaPublicDer = rsa.publicKey.export({ type: "spki", format: "der" });
  const rsaMessage = Buffer.from("content-encryption-key-0123456789");
  const oaepCiphertext = nodeCrypto.publicEncrypt(
    { key: rsa.publicKey, padding: nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    rsaMessage
  );
  if (!rsaOaepDecrypt(oaepCiphertext, rsaPrivateDer, { hash: "sha256" }).equals(rsaMessage)) throw new Error("oaep");

  const hmacKey = Buffer.alloc(32, 9);
  const hmacData = Buffer.from("message to authenticate");

  const base64Inputs = ["", "aGVsbG8=", "aGVsbG8", "aGVsbG8==", "a-b_", "a+b/", "YQ==", "YQ", "a b=", "####", "aGVs\nbG8=", "ab=="];
  const base64Options = [{}, { urlSafe: true }, { urlSafe: true, padding: true }, { padding: false }, { urlSafe: false }];

  const vectors = {
    symmetric: {
      plaintext,
      base64Key,
      textKey,
      bits256: sym.encrypt({ plaintext, key: base64Key, keySize: SymmetricKeySize.Bits256 }),
      bits128: sym.encrypt({ plaintext, key: textKey, keySize: SymmetricKeySize.Bits128 }),
      bits128BufferKey: sym.encrypt({ plaintext, key: Buffer.alloc(32, 7), keySize: SymmetricKeySize.Bits128 })
    },
    rootKey: {
      root: crypto.encryption().symmetric().encryptWithRootEncryptionKey(plaintext, { ROOT_ENCRYPTION_KEY: base64Key }),
      text: crypto.encryption().symmetric().encryptWithRootEncryptionKey(plaintext, { ENCRYPTION_KEY: textKey })
    },
    asymmetric: {
      plaintext,
      nacl: {
        alice: naclAlice,
        bob: naclBob,
        sealed: crypto.encryption().asymmetric().encrypt(plaintext, naclBob.publicKey, naclAlice.privateKey)
      },
      fips: {
        alice: fipsAlice,
        bob: fipsBob,
        sealed: fipsAsym.encryptAsymmetric(plaintext, fipsBob.publicKey, fipsAlice.privateKey)
      }
    },
    password: {
      password,
      longPassword: "x".repeat(80),
      bcrypt: await bcrypt.hash(password, 4),
      bcryptLong: await bcrypt.hash("x".repeat(80), 4),
      fips: await hasherFipsValidated().hash(password, 10)
    },
    hashing: {
      md5Hex: crypto.hashing().md5("hello world"),
      md5Base64: crypto.hashing().md5("hello world", "base64" as never),
      hashtext: ["", "a", "hello world", "org-lock:3f1c", "ünïcödé ✓", "x".repeat(200)].map((text) => ({
        text,
        hash: hashtext(text),
        lock: pgAdvisoryLockHashText(text)
      })),
      cacheKeyBuffer: generateCacheKeyFromBuffer(Buffer.from("hello world")),
      cacheKeyJson: JSON.stringify({ projectId: "p1", path: "/", n: 3 }),
      cacheKeyData: generateCacheKeyFromData({ projectId: "p1", path: "/", n: 3 })
    },
    blindIndex: {
      kmsDataKey: kmsDataKey.toString("base64"),
      derivedKey: blindIndexKey.toString("base64"),
      value: "super-secret-value ✓",
      index: await generateSecretValueBlindIndex(Buffer.from("super-secret-value ✓"), blindIndexKey),
      legacy: {
        secretName: "DATABASE_URL",
        salt: blindSalt,
        rootEncryptionKey: base64Key,
        encryptionKey: textKey,
        base64: {
          ...encSaltRoot,
          index: await buildSecretBlindIndexFromName({
            secretName: "DATABASE_URL",
            keyEncoding: "base64" as never,
            rootEncryptionKey: base64Key,
            ...encSaltRoot
          })
        },
        utf8: {
          ...encSaltText,
          index: await buildSecretBlindIndexFromName({
            secretName: "DATABASE_URL",
            keyEncoding: "utf8" as never,
            encryptionKey: textKey,
            ...encSaltText
          })
        }
      }
    },
    cookieSigningKey: {
      rootKey: kmsDataKey.toString("base64"),
      derived: deriveCookieSigningKey(kmsDataKey)
    },
    argon2: {
      password,
      salt: "0a1b2c3d4e5f60718293a4b5c6d7e8f9",
      hash: (
        await argon2.hash(password, {
          salt: Buffer.from("0a1b2c3d4e5f60718293a4b5c6d7e8f9"),
          memoryCost: 65536,
          timeCost: 3,
          parallelism: 1,
          hashLength: 32,
          type: argon2.argon2id,
          raw: true
        })
      ).toString("base64")
    },
    hmac: {
      key: hmacKey.toString("base64"),
      data: hmacData.toString("base64"),
      macs: Object.values(HmacAlgorithm).map((algorithm) => ({
        algorithm,
        keyByteLength: hmacService(algorithm).getKeyByteLength(),
        mac: hmacService(algorithm).generateMac(hmacData, hmacKey).toString("base64")
      }))
    },
    srp: {
      email,
      password,
      salt: userKeys.salt,
      verifier: userKeys.verifier,
      serverPrivateKey: serverKey.privateKey,
      serverPublicKey: serverKey.pubKey,
      clientPublicKey,
      clientProof,
      proofAccepted
    },
    userKey: {
      email,
      password,
      v2: { ...userKeys, iv: userKeys.encryptedPrivateKeyIV, tag: userKeys.encryptedPrivateKeyTag },
      v1: { password: v1Password, privateKey: naclAlice.privateKey, ...v1Private }
    },
    rsa: {
      privateKeyDer: rsaPrivateDer.toString("base64"),
      publicKeyDer: rsaPublicDer.toString("base64"),
      message: rsaMessage.toString("base64"),
      pkcs1Ciphertext: rsaPkcs1Encrypt(rsaMessage, rsaPublicDer).toString("base64"),
      oaepSha256Ciphertext: oaepCiphertext.toString("base64"),
      signature: rsaSign(rsaMessage, rsaPrivateDer).toString("base64")
    },
    sign: signVectors,
    secretEncryption: {
      privateKey: memberKeys.privateKey,
      latestKey,
      row: integrationAuthRow,
      decrypted: decryptedIntegrationAuth.decrypted
    },
    base64: {
      isBase64: base64Inputs.flatMap((input) =>
        base64Options.map((options) => ({ input, options, valid: isBase64(input, options) }))
      ),
      sizes: base64Inputs.map((input) => ({
        input,
        size: getBase64SizeInBytes(input),
        decoded: Buffer.from(input, "base64").toString("hex")
      }))
    }
  };

  writeFileSync(process.argv[2], `${JSON.stringify(vectors, null, 2)}\n`);
};

void main().then(() => process.exit(0));
