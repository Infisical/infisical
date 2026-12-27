import * as x509 from "@peculiar/x509";

import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { KmsDataKey, TCipherPair, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { createSerialNumber, keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipIssuingCa } from "../../models/kmip-issuing-ca";
import { OrgKmipCa, TGeneratedKmipCa } from "../../models/org-kmip-ca";
import { TKmipStores, TOrgKmipCaStore } from "../dependencies";

export type TOrgKmipCas = {
  serverCa: KmipIssuingCa;
  clientCa: KmipIssuingCa;
};

export type TOrgKmipCaService = {
  // Creates the org's CA set on first use.
  getOrgCas(orgId: string): Promise<TOrgKmipCas>;
};

const CA_KEY_ALGORITHM = CertKeyAlgorithm.RSA_2048;
const ROOT_CA_VALIDITY_YEARS = 20;
const INTERMEDIATE_CA_VALIDITY_YEARS = 10;

const yearsAfter = (date: Date, years: number) => new Date(new Date(date).setFullYear(date.getFullYear() + years));

const exportPkcs8 = (privateKey: CryptoKey) =>
  Buffer.from(crypto.nativeCrypto.KeyObject.from(privateKey).export({ type: "pkcs8", format: "der" }));

const generateRootCa = async (
  orgId: string,
  alg: ReturnType<typeof keyAlgorithmToAlgCfg>
): Promise<{ root: TGeneratedKmipCa; rootKeys: CryptoKeyPair }> => {
  const rootKeys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
  const serialNumber = createSerialNumber();
  const issuedAt = new Date();
  const expiration = yearsAfter(issuedAt, ROOT_CA_VALIDITY_YEARS);
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    name: `CN=KMIP Root CA,OU=${orgId}`,
    serialNumber,
    notBefore: issuedAt,
    notAfter: expiration,
    signingAlgorithm: alg,
    keys: rootKeys,
    extensions: [
      // eslint-disable-next-line no-bitwise
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      new x509.BasicConstraintsExtension(true, 1, true),
      await x509.SubjectKeyIdentifierExtension.create(rootKeys.publicKey)
    ]
  });
  return {
    root: { serialNumber, issuedAt, expiration, certificate, privateKey: exportPkcs8(rootKeys.privateKey) },
    rootKeys
  };
};

const issueIntermediateCa = async ({
  orgId,
  commonName,
  root,
  rootKeys,
  alg
}: {
  orgId: string;
  commonName: string;
  root: x509.X509Certificate;
  rootKeys: CryptoKeyPair;
  alg: ReturnType<typeof keyAlgorithmToAlgCfg>;
}): Promise<TGeneratedKmipCa> => {
  const serialNumber = createSerialNumber();
  const issuedAt = new Date();
  const expiration = yearsAfter(issuedAt, INTERMEDIATE_CA_VALIDITY_YEARS);
  const keys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
  const certificate = await x509.X509CertificateGenerator.create({
    serialNumber,
    subject: `CN=${commonName},OU=${orgId}`,
    issuer: root.subject,
    notBefore: issuedAt,
    notAfter: expiration,
    signingKey: rootKeys.privateKey,
    publicKey: keys.publicKey,
    signingAlgorithm: alg,
    extensions: [
      new x509.KeyUsagesExtension(
        // eslint-disable-next-line no-bitwise
        x509.KeyUsageFlags.keyCertSign |
          x509.KeyUsageFlags.cRLSign |
          x509.KeyUsageFlags.digitalSignature |
          x509.KeyUsageFlags.keyEncipherment,
        true
      ),
      new x509.BasicConstraintsExtension(true, 0, true),
      await x509.AuthorityKeyIdentifierExtension.create(root, false),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey)
    ]
  });
  return { serialNumber, issuedAt, expiration, certificate, privateKey: exportPkcs8(keys.privateKey) };
};

const generateOrgCa = async (orgId: string, { encryptor }: TCipherPair): Promise<OrgKmipCa> => {
  const alg = keyAlgorithmToAlgCfg(CA_KEY_ALGORITHM);
  const { root, rootKeys } = await generateRootCa(orgId, alg);
  const issuer = { orgId, root: root.certificate, rootKeys, alg };
  const server = await issueIntermediateCa({ ...issuer, commonName: "KMIP Server Intermediate CA" });
  const client = await issueIntermediateCa({ ...issuer, commonName: "KMIP Client Intermediate CA" });
  return OrgKmipCa.create(
    { orgId, keyAlgorithm: CA_KEY_ALGORITHM, root, server, client },
    (plainText) => encryptor({ plainText }).cipherTextBlob
  );
};

const decryptCas = (ca: OrgKmipCa, { decryptor }: TCipherPair): TOrgKmipCas => {
  const decrypt = (cipherTextBlob: Buffer) => decryptor({ cipherTextBlob });
  return { serverCa: ca.serverCa(decrypt), clientCa: ca.clientCa(decrypt) };
};

export class OrgKmipCaService implements TOrgKmipCaService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TKmipStores>,
    private readonly orgKmipCaStore: TOrgKmipCaStore,
    private readonly kmsDataKeyService: TKmsDataKeyService
  ) {}

  async getOrgCas(orgId: string): Promise<TOrgKmipCas> {
    const cipher = await this.kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });

    // Primary: a lagging replica would send a request right after the first one off to generate keys the lock then
    // throws away.
    const existing = await this.orgKmipCaStore.findByOrg(orgId, { readFrom: ReadFrom.Primary });
    if (existing) return decryptCas(existing, cipher);

    // RSA key generation is CPU heavy, so it runs before the transaction; a request that loses the race discards it.
    const generated = await generateOrgCa(orgId, cipher);
    const ca = await this.transactionRunner.run(async ({ stores }) => {
      await stores.kmipLocks.orgKmipCaInit(orgId);
      // Re-read under the lock: a request that waited on it must use the set the first one stored.
      const stored = await stores.orgKmipCaStore.findByOrg(orgId, { readFrom: ReadFrom.Primary });
      if (stored) return stored;

      await stores.orgKmipCaStore.insert(generated);
      return generated;
    });
    return decryptCas(ca, cipher);
  }
}
