// Regenerates malformed.json: what the TypeScript implementation does with
// malformed encodings, truncated values and plaintext that is not UTF-8.
// Run it the same way as gen_vectors.ts:
//   cp gen_malformed.ts ../../../../../../backend/src/gen_malformed.tmp.ts
//   (cd ../../../../../../backend && npx tsx src/gen_malformed.tmp.ts "$OLDPWD/malformed.json"; rm src/gen_malformed.tmp.ts)
// The ML-DSA and ML-KEM sections need the PQC OpenSSL binary
// (PQC_OPENSSL_BIN_PATH / PQC_OPENSSL_LIB_PATH), and the recorded behavior is
// that of the Node release in backend/Dockerfile, so run it with that release.
// Every key below is a throwaway test fixture.
import nodeCrypto from "node:crypto";
import { writeFileSync } from "node:fs";

import bcrypt from "bcrypt";
import jsrp from "jsrp";
import nacl from "tweetnacl";

import { symmetricCipherService, SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { crypto, SymmetricKeySize } from "@app/lib/crypto/cryptography";
import { asymmetricFipsValidated } from "@app/lib/crypto/cryptography/asymmetric-fips";
import { hasherFipsValidated } from "@app/lib/crypto/cryptography/hash-fips";
import { HmacAlgorithm, hmacService } from "@app/lib/crypto/hmac";
import { KemAlgorithm, kemService } from "@app/lib/crypto/kem";
import { rsaOaepDecrypt, rsaPkcs1Decrypt, rsaPkcs1Encrypt, rsaSign, rsaVerify } from "@app/lib/crypto/rsa";
import { signingService } from "@app/lib/crypto/sign/signing";
import { AsymmetricKeyAlgorithm, SigningAlgorithm } from "@app/lib/crypto/sign/types";
import { verifySignature } from "@app/lib/crypto/signing";
import { generateSrpServerKey, generateUserSrpKeys, srpCheckClientProof } from "@app/lib/crypto/srp";
import { initLogger } from "@app/lib/logger";

type Outcome = { ok: boolean; output?: string | boolean; error?: string };

const attempt = async (fn: () => unknown): Promise<Outcome> => {
  try {
    const output = await fn();
    return { ok: true, output: Buffer.isBuffer(output) ? output.toString("base64") : (output as string | boolean) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
};

// Byte strings that are not UTF-8, each decoded differently by a naive decoder.
const invalidUtf8 = ["ff", "ffff", "61ff62", "e282", "e28241", "c0af", "eda080", "f09080", "f4908080", "80", "e282ace2", "efbbbf61"];

const urlSafe = (value: string) => value.replace(/\+/g, "-").replace(/\//g, "_");
const unpadded = (value: string) => value.replace(/=+$/, "");
const encodingVariants = (value: string) => ({
  urlSafe: urlSafe(value),
  unpadded: unpadded(value),
  lineBreaks: value.replace(/(.{8})/g, "$1\n"),
  spaces: ` ${value.slice(0, 5)} ${value.slice(5)} `,
  garbageInside: `${value.slice(0, 4)}!*${value.slice(4)}`,
  dataAfterPadding: `${unpadded(value)}==QUJD`,
  truncated: value.slice(0, Math.max(0, unpadded(value).length - 3)),
  empty: ""
});

const main = async () => {
  initLogger();
  await crypto.initialize(async () => false);
  const sym = crypto.encryption().symmetric();

  // License signatures
  const licenseKey = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const licenseContents = '{"customerId":"abc","features":{"rbac":true},"note":"héllo ✓"}';
  const licenseSignature = nodeCrypto.sign("sha256", Buffer.from(licenseContents), licenseKey.privateKey).toString("base64");
  const licenseCases = Object.entries({ valid: licenseSignature, ...encodingVariants(licenseSignature) }).map(
    ([name, signature]) => ({
      name,
      signature,
      valid: verifySignature(licenseContents, Buffer.from(signature, "base64"), licenseKey.publicKey)
    })
  );

  // Symmetric AES-256-GCM
  const base64Key = Buffer.alloc(32, 7).toString("base64");
  const rawKey = "0123456789abcdef0123456789abcdef";
  const sealRaw = (plaintext: Buffer, key: Buffer, ivLength: number) => {
    const iv = nodeCrypto.randomBytes(ivLength);
    const cipher = nodeCrypto.createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { ciphertext: ciphertext.toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") };
  };
  const symmetricCases: unknown[] = [];
  const addSymmetric = async (
    name: string,
    mode: "base64" | "raw",
    key: string,
    enc: { ciphertext: string; iv: string; tag: string }
  ) => {
    const outcome = await attempt(() =>
      sym.decrypt({ ...enc, key, keySize: mode === "base64" ? SymmetricKeySize.Bits256 : SymmetricKeySize.Bits128 })
    );
    symmetricCases.push({ name, mode, key, ...enc, ...outcome });
  };
  for (const [mode, key, keyBytes, ivLength] of [
    ["base64", base64Key, Buffer.from(base64Key, "base64"), 12],
    ["raw", rawKey, Buffer.from(rawKey), 16]
  ] as const) {
    for (const hex of invalidUtf8) {
      await addSymmetric(`invalid utf-8 ${hex}`, mode, key, sealRaw(Buffer.from(hex, "hex"), keyBytes, ivLength));
    }
    const good = sealRaw(Buffer.from("plaintext with enough length to matter ✓"), keyBytes, ivLength);
    await addSymmetric("valid", mode, key, good);
    const tag = Buffer.from(good.tag, "base64");
    for (const length of [0, 1, 4, 8, 12, 13, 14, 15]) {
      await addSymmetric(`tag truncated to ${length}`, mode, key, { ...good, tag: tag.subarray(0, length).toString("base64") });
    }
    await addSymmetric("tag with extra byte", mode, key, { ...good, tag: Buffer.concat([tag, Buffer.from([0])]).toString("base64") });
    await addSymmetric("wrong tag", mode, key, { ...good, tag: Buffer.alloc(16, 1).toString("base64") });
    for (const field of ["ciphertext", "iv", "tag"] as const) {
      for (const [variant, value] of Object.entries(encodingVariants(good[field]))) {
        await addSymmetric(`${field} ${variant}`, mode, key, { ...good, [field]: value });
      }
    }
    await addSymmetric("iv one byte", mode, key, sealRaw(Buffer.from("short iv"), keyBytes, 1));
    await addSymmetric("iv 32 bytes", mode, key, sealRaw(Buffer.from("long iv"), keyBytes, 32));
    await addSymmetric("empty plaintext", mode, key, sealRaw(Buffer.alloc(0), keyBytes, ivLength));
  }
  const goodBase64 = sealRaw(Buffer.from("key variants"), Buffer.from(base64Key, "base64"), 12);
  for (const [variant, value] of Object.entries(encodingVariants(base64Key))) {
    await addSymmetric(`base64 key ${variant}`, "base64", value, goodBase64);
  }
  await addSymmetric("base64 key of 16 bytes", "base64", Buffer.alloc(16, 7).toString("base64"), goodBase64);
  const goodRaw = sealRaw(Buffer.from("key variants"), Buffer.from(rawKey), 16);
  await addSymmetric("raw key of 31 bytes", "raw", rawKey.slice(1), goodRaw);
  await addSymmetric("raw key of 33 bytes", "raw", `${rawKey}0`, goodRaw);
  await addSymmetric("raw key empty", "raw", "", goodRaw);

  // KMS cipher blobs (iv || ciphertext || tag)
  const cipherCases: unknown[] = [];
  for (const [algorithm, keyLength] of [
    [SymmetricKeyAlgorithm.AES_GCM_256, 32],
    [SymmetricKeyAlgorithm.AES_GCM_128, 16]
  ] as const) {
    const service = symmetricCipherService(algorithm);
    const key = Buffer.alloc(keyLength, 5);
    const blob = service.encrypt(Buffer.from("kms payload"), key);
    const emptyBlob = service.encrypt(Buffer.alloc(0), key);
    const blobs: Record<string, Buffer> = {
      valid: blob,
      "empty plaintext": emptyBlob,
      empty: Buffer.alloc(0),
      "11 bytes": blob.subarray(0, 11),
      "12 bytes": blob.subarray(0, 12),
      "16 bytes": blob.subarray(0, 16),
      "27 bytes": emptyBlob.subarray(0, 27),
      "last byte dropped": blob.subarray(0, blob.length - 1),
      "first byte dropped": blob.subarray(1),
      "bit flipped": Buffer.from(blob.map((byte, index) => (index === 14 ? byte ^ 1 : byte)))
    };
    for (const [name, value] of Object.entries(blobs)) {
      cipherCases.push({ name, algorithm, key: key.toString("base64"), blob: value.toString("base64"), ...(await attempt(() => service.decrypt(value, key))) });
    }
    for (const length of [0, 15, 24, 33]) {
      const wrongKey = Buffer.alloc(length, 5);
      cipherCases.push({
        name: `key of ${length} bytes`,
        algorithm,
        key: wrongKey.toString("base64"),
        blob: blob.toString("base64"),
        ...(await attempt(() => service.decrypt(blob, wrongKey)))
      });
    }
  }

  // Asymmetric: NaCl box and the FIPS X25519 + AES-GCM scheme
  const asymmetricCases: unknown[] = [];
  const naclAlice = await crypto.encryption().asymmetric().generateKeyPair();
  const naclBob = await crypto.encryption().asymmetric().generateKeyPair();
  const fips = asymmetricFipsValidated();
  const fipsAlice = await fips.generateKeyPair();
  const fipsBob = await fips.generateKeyPair();
  type Sealed = { ciphertext: string; nonce: string; publicKey: string; privateKey: string };
  const addAsymmetric = async (name: string, scheme: "nacl" | "fips", input: Sealed) => {
    const outcome = await attempt(() =>
      scheme === "nacl" ? crypto.encryption().asymmetric().decrypt(input) : fips.decryptAsymmetric(input)
    );
    asymmetricCases.push({ name, scheme, ...input, ...outcome });
  };
  const naclSeal = (plaintext: Buffer): Sealed => {
    const nonce = nacl.randomBytes(24);
    const boxed = nacl.box(plaintext, nonce, Buffer.from(naclBob.publicKey, "base64"), Buffer.from(naclAlice.privateKey, "base64"));
    return {
      ciphertext: Buffer.from(boxed).toString("base64"),
      nonce: Buffer.from(nonce).toString("base64"),
      publicKey: naclAlice.publicKey,
      privateKey: naclBob.privateKey
    };
  };
  const fipsSeal = (plaintext: Buffer): Sealed => {
    const shared = nodeCrypto.diffieHellman({
      privateKey: nodeCrypto.createPrivateKey({ key: Buffer.from(fipsAlice.privateKey, "base64"), format: "der", type: "pkcs8" }),
      publicKey: nodeCrypto.createPublicKey({ key: Buffer.from(fipsBob.publicKey, "base64"), format: "der", type: "spki" })
    });
    const nonce = nodeCrypto.randomBytes(24);
    const cipher = nodeCrypto.createCipheriv("aes-256-gcm", nodeCrypto.createHash("sha256").update(shared).digest(), nonce.subarray(0, 12));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    return { ciphertext: ciphertext.toString("base64"), nonce: nonce.toString("base64"), publicKey: fipsAlice.publicKey, privateKey: fipsBob.privateKey };
  };
  for (const [scheme, seal] of [
    ["nacl", naclSeal],
    ["fips", fipsSeal]
  ] as const) {
    for (const hex of invalidUtf8) {
      await addAsymmetric(`invalid utf-8 ${hex}`, scheme, seal(Buffer.from(hex, "hex")));
    }
    const good = seal(Buffer.from("asymmetric plaintext with some length ✓"));
    await addAsymmetric("valid", scheme, good);
    await addAsymmetric("empty plaintext", scheme, seal(Buffer.alloc(0)));
    for (const field of ["ciphertext", "nonce", "publicKey", "privateKey"] as const) {
      for (const [variant, value] of Object.entries(encodingVariants(good[field]))) {
        await addAsymmetric(`${field} ${variant}`, scheme, { ...good, [field]: value });
      }
    }
    const nonce = Buffer.from(good.nonce, "base64");
    for (const length of [11, 12, 23, 25]) {
      const resized = Buffer.concat([nonce, Buffer.alloc(8)]).subarray(0, length);
      await addAsymmetric(`nonce of ${length} bytes`, scheme, { ...good, nonce: resized.toString("base64") });
    }
    const ciphertext = Buffer.from(good.ciphertext, "base64");
    for (const length of [1, 15, 16]) {
      await addAsymmetric(`ciphertext of ${length} bytes`, scheme, { ...good, ciphertext: ciphertext.subarray(0, length).toString("base64") });
    }
    await addAsymmetric("keys swapped", scheme, { ...good, publicKey: good.privateKey, privateKey: good.publicKey });
    await addAsymmetric("31-byte key material", scheme, { ...good, publicKey: Buffer.alloc(31, 1).toString("base64") });
  }

  // Password hashes
  const password = "correct horse battery staple";
  const bcryptHash = await bcrypt.hash(password, 4);
  const fipsHash = await hasherFipsValidated().hash(password, 10);
  const passwordCases: unknown[] = [];
  const bcryptHashes: Record<string, string> = {
    valid: bcryptHash,
    empty: "",
    truncated: bcryptHash.slice(0, 40),
    "one char short": bcryptHash.slice(0, -1),
    "extra char": `${bcryptHash}a`,
    "2a prefix": bcryptHash.replace("$2b$", "$2a$"),
    "2y prefix": bcryptHash.replace("$2b$", "$2y$"),
    "2x prefix": bcryptHash.replace("$2b$", "$2x$"),
    "unknown prefix": bcryptHash.replace("$2b$", "$3b$"),
    "cost 99": bcryptHash.replace("$04$", "$99$"),
    "cost 03": bcryptHash.replace("$04$", "$03$"),
    "cost not a number": bcryptHash.replace("$04$", "$xx$"),
    "invalid salt character": bcryptHash.replace(/^(.{10})./, "$1!"),
    "not a hash": "password",
    "fips hash": fipsHash,
    "leading space": ` ${bcryptHash}`
  };
  for (const [name, hash] of Object.entries(bcryptHashes)) {
    passwordCases.push({ name, scheme: "bcrypt", password, hash, ...(await attempt(() => bcrypt.compare(password, hash))) });
  }
  const [, , fipsCost, fipsBody] = fipsHash.split("$");
  const fipsHashes: Record<string, string> = {
    valid: fipsHash,
    empty: "",
    "bcrypt hash": bcryptHash,
    "missing body": `$v1$${fipsCost}$`,
    "missing cost": `$v1$$${fipsBody}`,
    "unknown version": `$v2$${fipsCost}$${fipsBody}`,
    "cost not a number": `$v1$xx$${fipsBody}`,
    "cost with suffix": `$v1$${fipsCost}abc$${fipsBody}`,
    "cost zero": `$v1$0$${fipsBody}`,
    "cost negative": `$v1$-1$${fipsBody}`,
    "cost other": `$v1$11$${fipsBody}`,
    "cost float": `$v1$10.5$${fipsBody}`,
    "cost with plus": `$v1$+10$${fipsBody}`,
    "cost with space": `$v1$ 10$${fipsBody}`,
    "cost with tab and newline": `$v1$\t10\n$${fipsBody}`,
    "cost with exponent": `$v1$1e1$${fipsBody}`,
    "cost with zero fraction": `$v1$10.0$${fipsBody}`,
    "cost with trailing dot": `$v1$10.$${fipsBody}`,
    "cost hex": `$v1$0xa$${fipsBody}`,
    "cost hex uppercase": `$v1$0XA$${fipsBody}`,
    "cost octal": `$v1$0o12$${fipsBody}`,
    "cost binary": `$v1$0b1010$${fipsBody}`,
    "cost signed hex": `$v1$+0xa$${fipsBody}`,
    "cost hex float": `$v1$0x1p3$${fipsBody}`,
    "cost with underscore": `$v1$1_0$${fipsBody}`,
    "cost leading zeros": `$v1$0010$${fipsBody}`,
    "cost Infinity": `$v1$Infinity$${fipsBody}`,
    "cost empty exponent": `$v1$10e$${fipsBody}`,
    "cost 100e-1": `$v1$100e-1$${fipsBody}`,
    "cost fullwidth digits": `$v1$１０$${fipsBody}`,
    "body too long": `$v1$${fipsCost}$${fipsBody}QUJD`,
    "extra segment": `${fipsHash}$extra`,
    "body url-safe": `$v1$${fipsCost}$${urlSafe(fipsBody)}`,
    "body unpadded": `$v1$${fipsCost}$${unpadded(fipsBody)}`,
    "body truncated": `$v1$${fipsCost}$${fipsBody.slice(0, 40)}`,
    "body garbage": `$v1$${fipsCost}$${fipsBody.slice(0, 4)}!*${fipsBody.slice(4)}`,
    "body short": `$v1$${fipsCost}$${Buffer.alloc(16, 1).toString("base64")}`,
    "no leading dollar": fipsHash.slice(1)
  };
  for (const [name, hash] of Object.entries(fipsHashes)) {
    passwordCases.push({ name, scheme: "fips", password, hash, ...(await attempt(() => hasherFipsValidated().compare(password, hash))) });
  }

  // HMAC verification
  const hmacKey = Buffer.alloc(32, 9);
  const hmacData = Buffer.from("message to authenticate");
  const hmacCases: unknown[] = [];
  for (const algorithm of Object.values(HmacAlgorithm)) {
    const service = hmacService(algorithm);
    const mac = service.generateMac(hmacData, hmacKey);
    const macs: Record<string, Buffer> = {
      valid: mac,
      empty: Buffer.alloc(0),
      truncated: mac.subarray(0, mac.length - 1),
      extended: Buffer.concat([mac, Buffer.from([0])]),
      "bit flipped": Buffer.from(mac.map((byte, index) => (index === 0 ? byte ^ 1 : byte)))
    };
    for (const [name, value] of Object.entries(macs)) {
      hmacCases.push({
        name,
        algorithm,
        key: hmacKey.toString("base64"),
        data: hmacData.toString("base64"),
        mac: value.toString("base64"),
        ...(await attempt(() => service.verifyMac(hmacData, value, hmacKey)))
      });
    }
  }

  // SRP client proofs
  const email = "user@example.com";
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
  const groupModulus =
    "ac6bdb41324a9a9bf166de5e1389582faf72b6651987ee07fc3192943db56050a37329cbb4a099ed8193e0757767a13dd52312ab4b03310dcd7f48a9da04fd50e8083969edb767b0cf6095179a163ab3661a05fbd5faaae82918a9962f0b93b855f97993ec975eeaa80d740adbf4ff747359d041d5c33ea71d281e446b14773bca97b43a23fb801676bd207a436c6481f1d2b9078717461a5b9d32e688f87748544523b524b0d57d5ea77a2775d2ecfa032cfbdbf52fb3786160279004e57ae6af874e7303ce53299ccc041c7bc308d82a5698f3a8d0c38271ae35f8e9dbfbb694b5c803d89f7ae435de236d525f54759b65e372fcd68ef20fa7111f9e4aff73";
  const proofs: Record<string, [string, string]> = {
    valid: [clientPublicKey, clientProof],
    "uppercase proof": [clientPublicKey, clientProof.toUpperCase()],
    "uppercase public key": [clientPublicKey.toUpperCase(), clientProof],
    "empty proof": [clientPublicKey, ""],
    "truncated proof": [clientPublicKey, clientProof.slice(0, -2)],
    "odd-length proof": [clientPublicKey, clientProof.slice(0, -1)],
    "proof with 0x": [clientPublicKey, `0x${clientProof}`],
    "proof with spaces": [clientPublicKey, ` ${clientProof} `],
    "non-hex proof": [clientPublicKey, "zz".repeat(32)],
    "proof with leading zeros": [clientPublicKey, `00${clientProof}`],
    "public key zero": ["00", clientProof],
    "public key empty": ["", clientProof],
    "public key is the modulus": [groupModulus, clientProof],
    "public key twice the modulus": [(BigInt(`0x${groupModulus}`) * 2n).toString(16), clientProof],
    "public key with leading zeros": [`00${clientPublicKey}`, clientProof],
    "odd-length public key": [clientPublicKey.slice(0, -1), clientProof],
    "non-hex public key": [`zz${clientPublicKey.slice(2)}`, clientProof]
  };
  const srpCases: unknown[] = [];
  for (const [name, [publicKey, proof]] of Object.entries(proofs)) {
    srpCases.push({
      name,
      clientPublicKey: publicKey,
      clientProof: proof,
      ...(await attempt(() => srpCheckClientProof(userKeys.salt, userKeys.verifier, serverKey.privateKey, publicKey, proof)))
    });
  }

  // Signature verification with malformed signatures and keys
  const signCases: unknown[] = [];
  const signData = Buffer.from("cross-language payload");
  const pqcSignCases: unknown[] = [];
  for (const [keyAlgorithm, signingAlgorithm] of [
    [AsymmetricKeyAlgorithm.ML_DSA_44, SigningAlgorithm.ML_DSA_44],
    [AsymmetricKeyAlgorithm.ML_DSA_65, SigningAlgorithm.ML_DSA_65],
    [AsymmetricKeyAlgorithm.ML_DSA_87, SigningAlgorithm.ML_DSA_87],
    [AsymmetricKeyAlgorithm.RSA_2048, SigningAlgorithm.RSASSA_PKCS1_V1_5_SHA_256],
    [AsymmetricKeyAlgorithm.RSA_2048, SigningAlgorithm.RSASSA_PSS_SHA_256],
    [AsymmetricKeyAlgorithm.ECC_NIST_P256, SigningAlgorithm.ECDSA_SHA_256],
    [AsymmetricKeyAlgorithm.ED25519, SigningAlgorithm.ED25519]
  ] as const) {
    const service = signingService(keyAlgorithm);
    const privateKey = Buffer.from(await service.generateAsymmetricPrivateKey());
    const publicKey = await service.getPublicKeyFromPrivateKey(privateKey);
    const signature = await service.sign(signData, privateKey, signingAlgorithm, false);
    const inputs: Record<string, { signature: Buffer; publicKey: Buffer }> = {
      valid: { signature, publicKey },
      "empty signature": { signature: Buffer.alloc(0), publicKey },
      "truncated signature": { signature: signature.subarray(0, signature.length - 1), publicKey },
      "extended signature": { signature: Buffer.concat([signature, Buffer.from([0])]), publicKey },
      "bit flipped signature": { signature: Buffer.from(signature.map((byte, index) => (index === 8 ? byte ^ 1 : byte))), publicKey },
      "garbage signature": { signature: Buffer.from("not a signature"), publicKey },
      "empty public key": { signature, publicKey: Buffer.alloc(0) },
      "truncated public key": { signature, publicKey: publicKey.subarray(0, publicKey.length - 2) },
      "garbage public key": { signature, publicKey: Buffer.from("not a key") },
      "private key as public key": { signature, publicKey: privateKey }
    };
    const cases = keyAlgorithm.startsWith("ML_DSA") ? pqcSignCases : signCases;
    for (const [name, input] of Object.entries(inputs)) {
      cases.push({
        name,
        keyAlgorithm,
        signingAlgorithm,
        data: signData.toString("base64"),
        signature: input.signature.toString("base64"),
        publicKey: input.publicKey.toString("base64"),
        ...(await attempt(() => service.verify(signData, input.signature, input.publicKey, signingAlgorithm, false)))
      });
    }
  }

  // RSA key transport and certificate signature verification
  const rsaKeys = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rsaPrivateDer = rsaKeys.privateKey.export({ type: "pkcs8", format: "der" });
  const rsaPublicDer = rsaKeys.publicKey.export({ type: "spki", format: "der" });
  const otherRsaPrivateDer = nodeCrypto
    .generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "der" });
  const ecPrivateDer = nodeCrypto
    .generateKeyPairSync("ec", { namedCurve: "P-256" })
    .privateKey.export({ type: "pkcs8", format: "der" });
  const rsaPkcs1PrivateDer = rsaKeys.privateKey.export({ type: "pkcs1", format: "der" });
  const transportKey = Buffer.from("0123456789abcdef0123456789abcdef");
  const damage = (value: Buffer): Record<string, Buffer> => ({
    valid: value,
    empty: Buffer.alloc(0),
    truncated: value.subarray(0, value.length - 1),
    extended: Buffer.concat([value, Buffer.from([0])]),
    "leading zero added": Buffer.concat([Buffer.from([0]), value]),
    "bit flipped": Buffer.from(value.map((byte, index) => (index === 8 ? byte ^ 1 : byte))),
    "all zero": Buffer.alloc(value.length),
    "all ones": Buffer.alloc(value.length, 0xff),
    garbage: Buffer.from("not a ciphertext")
  });
  const badPrivateKeys: Record<string, Buffer> = {
    "empty private key": Buffer.alloc(0),
    "truncated private key": rsaPrivateDer.subarray(0, rsaPrivateDer.length - 2),
    "garbage private key": Buffer.from("not a key"),
    "pkcs1 private key": rsaPkcs1PrivateDer,
    "ec private key": ecPrivateDer,
    "public key as private key": rsaPublicDer,
    "other private key": otherRsaPrivateDer
  };

  const rsaDecryptCases: unknown[] = [];
  const addRsaDecrypt = async (
    scheme: string,
    name: string,
    ciphertext: Buffer,
    privateKey: Buffer,
    decrypt: (ciphertext: Buffer, privateKey: Buffer) => Buffer,
    extra: Record<string, string> = {}
  ) => {
    rsaDecryptCases.push({
      scheme,
      name,
      ciphertext: ciphertext.toString("base64"),
      privateKey: privateKey.toString("base64"),
      ...extra,
      ...(await attempt(() => decrypt(ciphertext, privateKey)))
    });
  };
  const pkcs1Ciphertext = rsaPkcs1Encrypt(transportKey, rsaPublicDer);
  for (const [name, ciphertext] of Object.entries(damage(pkcs1Ciphertext))) {
    await addRsaDecrypt("pkcs1", `ciphertext ${name}`, ciphertext, rsaPrivateDer, rsaPkcs1Decrypt);
  }
  for (const [name, privateKey] of Object.entries(badPrivateKeys)) {
    await addRsaDecrypt("pkcs1", name, pkcs1Ciphertext, privateKey, rsaPkcs1Decrypt);
  }
  const oaepLabel = Buffer.from("label");
  const oaepEncrypt = (hash: string, label?: Buffer) =>
    nodeCrypto.publicEncrypt(
      { key: rsaKeys.publicKey, padding: nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: hash, oaepLabel: label },
      transportKey
    );
  const oaepCiphertext = oaepEncrypt("sha256");
  const oaep = (hash: string, label?: Buffer) => (ciphertext: Buffer, privateKey: Buffer) =>
    rsaOaepDecrypt(ciphertext, privateKey, { hash, label });
  for (const [name, ciphertext] of Object.entries(damage(oaepCiphertext))) {
    await addRsaDecrypt("oaep", `ciphertext ${name}`, ciphertext, rsaPrivateDer, oaep("sha256"), { hash: "sha256" });
  }
  for (const [name, privateKey] of Object.entries(badPrivateKeys)) {
    await addRsaDecrypt("oaep", name, oaepCiphertext, privateKey, oaep("sha256"), { hash: "sha256" });
  }
  for (const hash of ["sha1", "SHA256", "sha-256", "SHA-256", "sha384", "sha512", "md5", "sha3-256", "", "nope"]) {
    await addRsaDecrypt("oaep", `decrypt sha256 ciphertext as "${hash}"`, oaepCiphertext, rsaPrivateDer, oaep(hash), { hash });
  }
  for (const hash of ["sha1", "sha-1", "sha224", "sha384", "sha-384", "sha512", "sha-512", "sha512-256", "sha3-256", "md5"]) {
    await addRsaDecrypt("oaep", `${hash} round trip`, oaepEncrypt(hash), rsaPrivateDer, oaep(hash), { hash });
  }
  const labelled = { hash: "sha256", label: oaepLabel.toString("base64") };
  await addRsaDecrypt("oaep", "label round trip", oaepEncrypt("sha256", oaepLabel), rsaPrivateDer, oaep("sha256", oaepLabel), labelled);
  await addRsaDecrypt("oaep", "label missing from ciphertext", oaepCiphertext, rsaPrivateDer, oaep("sha256", oaepLabel), labelled);
  await addRsaDecrypt("oaep", "label missing from decrypt", oaepEncrypt("sha256", oaepLabel), rsaPrivateDer, oaep("sha256"), { hash: "sha256" });
  await addRsaDecrypt("oaep", "pkcs1 ciphertext", pkcs1Ciphertext, rsaPrivateDer, oaep("sha256"), { hash: "sha256" });
  await addRsaDecrypt("pkcs1", "oaep ciphertext", oaepCiphertext, rsaPrivateDer, rsaPkcs1Decrypt);

  const selfSign = (privateKey: nodeCrypto.KeyObject, publicKey: nodeCrypto.KeyObject, digest: string | null) => {
    const spki = publicKey.export({ type: "spki", format: "der" });
    const tlv = (tag: number, content: Buffer) => {
      let length = Buffer.from([0x82, Math.floor(content.length / 256), content.length % 256]);
      if (content.length < 128) length = Buffer.from([content.length]);
      else if (content.length < 256) length = Buffer.from([0x81, content.length]);
      return Buffer.concat([Buffer.from([tag]), length, content]);
    };
    const name = tlv(0x30, tlv(0x31, tlv(0x30, Buffer.concat([Buffer.from("0603550403", "hex"), tlv(0x0c, Buffer.from("vector"))]))));
    const signatureAlgorithm = Buffer.from(
      digest === null ? "300506032b6570" : digest ? "300d06092a864886f70d01010b0500" : "300a06082a8648ce3d040302",
      "hex"
    );
    const validity = tlv(0x30, Buffer.concat([tlv(0x17, Buffer.from("260101000000Z")), tlv(0x17, Buffer.from("460101000000Z"))]));
    const toBeSigned = tlv(
      0x30,
      Buffer.concat([Buffer.from("a003020102020101", "hex"), signatureAlgorithm, name, validity, name, spki])
    );
    const signature = nodeCrypto.sign(digest === null ? null : "sha256", toBeSigned, privateKey);
    return tlv(0x30, Buffer.concat([toBeSigned, signatureAlgorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature]))]));
  };
  const rsaCertificate = selfSign(rsaKeys.privateKey, rsaKeys.publicKey, "sha256");
  const ecKeys = nodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecCertificate = selfSign(ecKeys.privateKey, ecKeys.publicKey, "");
  const edKeys = nodeCrypto.generateKeyPairSync("ed25519");
  const edCertificate = selfSign(edKeys.privateKey, edKeys.publicKey, null);
  const rsaSignedData = Buffer.from("cross-language rsa payload");
  const rsaSignature = rsaSign(rsaSignedData, rsaPrivateDer);
  const rsaVerifyCases: unknown[] = [];
  const addRsaVerify = async (name: string, signature: Buffer, certificate: Buffer, digest: string, data = rsaSignedData) => {
    rsaVerifyCases.push({
      name,
      data: data.toString("base64"),
      signature: signature.toString("base64"),
      certificate: certificate.toString("base64"),
      digest,
      ...(await attempt(() => rsaVerify(data, signature, certificate, digest)))
    });
  };
  for (const [name, signature] of Object.entries(damage(rsaSignature))) {
    await addRsaVerify(`signature ${name}`, signature, rsaCertificate, "sha256");
  }
  for (const digest of ["SHA256", "Sha256", "sha-256", "sha512-256", "sha1", "sha384", "sha512", "md5", "sha224", "sha3-256", "", "nope"]) {
    await addRsaVerify(`sha256 signature checked as "${digest}"`, rsaSignature, rsaCertificate, digest);
  }
  for (const digest of ["sha1", "sha224", "sha384", "sha512", "md5"]) {
    const signer = nodeCrypto.createSign(`RSA-${digest.toUpperCase()}`);
    signer.update(rsaSignedData);
    await addRsaVerify(`${digest} round trip`, signer.sign(rsaKeys.privateKey), rsaCertificate, digest);
  }
  await addRsaVerify("other data", rsaSignature, rsaCertificate, "sha256", Buffer.from("other"));
  await addRsaVerify("empty data", rsaSignature, rsaCertificate, "sha256", Buffer.alloc(0));
  await addRsaVerify("empty certificate", rsaSignature, Buffer.alloc(0), "sha256");
  await addRsaVerify("truncated certificate", rsaSignature, rsaCertificate.subarray(0, rsaCertificate.length - 2), "sha256");
  await addRsaVerify("certificate with trailing byte", rsaSignature, Buffer.concat([rsaCertificate, Buffer.from([0])]), "sha256");
  await addRsaVerify("garbage certificate", rsaSignature, Buffer.from("not a certificate"), "sha256");
  await addRsaVerify("public key as certificate", rsaSignature, rsaPublicDer, "sha256");
  await addRsaVerify("pem certificate", rsaSignature, Buffer.from(new nodeCrypto.X509Certificate(rsaCertificate).toString()), "sha256");
  await addRsaVerify("ec certificate", rsaSignature, ecCertificate, "sha256");
  await addRsaVerify("ed25519 certificate", rsaSignature, edCertificate, "sha256");
  await addRsaVerify(
    "ecdsa signature with ec certificate",
    nodeCrypto.sign("sha256", rsaSignedData, ecKeys.privateKey),
    ecCertificate,
    "sha256"
  );

  // ML-KEM decapsulation and key unwrapping
  const kemCases: unknown[] = [];
  for (const algorithm of Object.values(KemAlgorithm)) {
    const kem = kemService(algorithm);
    const privateKey = await kem.generatePrivateKey();
    const publicKey = await kem.getPublicKeyFromPrivateKey(privateKey);
    const otherPrivateKey = await kem.generatePrivateKey();
    const { ciphertext } = await kem.encapsulate(publicKey);
    const wrapped = await kem.wrapKey(publicKey, transportKey);
    const add = async (operation: string, name: string, key: Buffer, input: Buffer, fn: () => Promise<Buffer>) => {
      kemCases.push({
        algorithm,
        operation,
        name,
        key: key.toString("base64"),
        input: input.toString("base64"),
        ...(await attempt(fn))
      });
    };
    const flip = (value: Buffer, index: number) => Buffer.from(value.map((byte, i) => (i === index ? byte ^ 1 : byte)));
    const ciphertexts: Record<string, Buffer> = {
      valid: ciphertext,
      empty: Buffer.alloc(0),
      truncated: ciphertext.subarray(0, ciphertext.length - 1),
      extended: Buffer.concat([ciphertext, Buffer.from([0])]),
      "bit flipped": flip(ciphertext, 8),
      "all zero": Buffer.alloc(ciphertext.length),
      "all ones": Buffer.alloc(ciphertext.length, 0xff)
    };
    for (const [name, input] of Object.entries(ciphertexts)) {
      await add("decapsulate", `ciphertext ${name}`, privateKey, input, () => kem.decapsulate(privateKey, input));
    }
    const ciphertextEnd = 2 + ciphertext.length;
    const wrappedKeys: Record<string, Buffer> = {
      valid: wrapped,
      empty: Buffer.alloc(0),
      "without plaintext": wrapped.subarray(0, ciphertextEnd + 12 + 16),
      "one plaintext byte": wrapped.subarray(0, ciphertextEnd + 12 + 16 + 1),
      truncated: wrapped.subarray(0, wrapped.length - 1),
      extended: Buffer.concat([wrapped, Buffer.from([0])]),
      "version 0": Buffer.concat([Buffer.from([0]), wrapped.subarray(1)]),
      "version 2": Buffer.concat([Buffer.from([2]), wrapped.subarray(1)]),
      "algorithm id 0": Buffer.concat([wrapped.subarray(0, 1), Buffer.from([0]), wrapped.subarray(2)]),
      "algorithm id 4": Buffer.concat([wrapped.subarray(0, 1), Buffer.from([4]), wrapped.subarray(2)]),
      "kem ciphertext bit flipped": flip(wrapped, 10),
      "iv bit flipped": flip(wrapped, ciphertextEnd),
      "tag bit flipped": flip(wrapped, ciphertextEnd + 12),
      "plaintext bit flipped": flip(wrapped, wrapped.length - 1),
      garbage: Buffer.from("not a wrapped key")
    };
    for (const [name, input] of Object.entries(wrappedKeys)) {
      await add("unwrap", `wrapped key ${name}`, privateKey, input, () => kem.unwrapKey(privateKey, input));
    }
    const keys: Record<string, Buffer> = {
      "other private key": otherPrivateKey,
      "empty private key": Buffer.alloc(0),
      "truncated private key": privateKey.subarray(0, privateKey.length - 2),
      "garbage private key": Buffer.from("not a key"),
      "public key as private key": publicKey,
      "rsa private key": rsaPrivateDer
    };
    for (const [name, key] of Object.entries(keys)) {
      await add("decapsulate", name, key, ciphertext, () => kem.decapsulate(key, ciphertext));
      await add("unwrap", name, key, wrapped, () => kem.unwrapKey(key, wrapped));
    }
    const publicKeys: Record<string, Buffer> = {
      "empty public key": Buffer.alloc(0),
      "truncated public key": publicKey.subarray(0, publicKey.length - 2),
      "garbage public key": Buffer.from("not a key"),
      "private key as public key": privateKey,
      "rsa public key": rsaPublicDer
    };
    for (const [name, key] of Object.entries(publicKeys)) {
      await add("encapsulate", name, key, Buffer.alloc(0), async () => (await kem.encapsulate(key)).ciphertext);
      await add("wrap", name, key, transportKey, () => kem.wrapKey(key, transportKey));
    }
    await add("wrap", "empty plaintext", publicKey, Buffer.alloc(0), () => kem.wrapKey(publicKey, Buffer.alloc(0)));
  }

  const vectors = {
    licenseSignature: {
      publicKeyPem: licenseKey.publicKey.export({ type: "pkcs1", format: "pem" }),
      contents: licenseContents,
      cases: licenseCases
    },
    symmetric: symmetricCases,
    cipher: cipherCases,
    asymmetric: asymmetricCases,
    password: passwordCases,
    hmac: hmacCases,
    srp: { verifier: userKeys.verifier, serverPrivateKey: serverKey.privateKey, cases: srpCases },
    sign: signCases,
    signPqc: pqcSignCases,
    rsaDecrypt: rsaDecryptCases,
    rsaVerify: rsaVerifyCases,
    kem: kemCases
  };
  writeFileSync(process.argv[2], `${JSON.stringify(vectors, null, 2)}\n`);
};

void main().then(() => process.exit(0));
