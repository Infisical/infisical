import * as x509 from "@peculiar/x509";

import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { KmsDataKey, TCipherPair, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  createSerialNumber,
  getNotAfterWithClockSkew,
  getNotBeforeWithClockSkew,
  keyAlgorithmToAlgCfg
} from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { OrgGatewayCa, TOrgGatewayCaMaterial } from "../../models/org-gateway-ca";
import { TGatewayStores, TOrgGatewayCaStore } from "../dependencies";
import { constructPemChain } from "../helpers/pem-chain";

// DER private keys (pkcs8) and certificates, and PEM chains, decrypted with the org's data key.
export type TOrgGatewayCas = {
  rootGatewayCaPrivateKey: Buffer;
  rootGatewayCaCertificate: Buffer;
  gatewayServerCaPrivateKey: Buffer;
  gatewayServerCaCertificate: Buffer;
  gatewayServerCaCertificateChain: Buffer;
  gatewayClientCaPrivateKey: Buffer;
  gatewayClientCaCertificate: Buffer;
  gatewayClientCaCertificateChain: Buffer;
};

export type TOrgGatewayCaService = {
  // Creates the org's CA set on first use.
  getOrgCas(orgId: string): Promise<TOrgGatewayCas>;
  // Never creates: null when the org has no CA set yet. Replica read, as connection details always did. KMS is only
  // called by decryptForClientIssuance(), so a caller can refuse the request on cheaper checks first.
  findOrgCas(orgId: string): Promise<TOrgGatewayCaHandle | null>;
};

// What signing a tunnel client certificate needs: the root and server CA private keys stay encrypted.
export type TOrgGatewayClientIssuanceCas = Pick<
  TOrgGatewayCas,
  "rootGatewayCaCertificate" | "gatewayServerCaCertificate" | "gatewayClientCaCertificate" | "gatewayClientCaPrivateKey"
>;

export type TOrgGatewayCaHandle = { decryptForClientIssuance(): Promise<TOrgGatewayClientIssuanceCas> };

const CA_EXPIRY_YEAR = 2045;

const caExpiration = () => new Date(new Date().setFullYear(CA_EXPIRY_YEAR));

const exportPkcs8 = (privateKey: CryptoKey) =>
  Buffer.from(crypto.nativeCrypto.KeyObject.from(privateKey).export({ type: "pkcs8", format: "der" }));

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
}) => {
  const keys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
  const certificate = await x509.X509CertificateGenerator.create({
    serialNumber: createSerialNumber(),
    subject: `O=${orgId},CN=${commonName}`,
    issuer: root.subject,
    notBefore: getNotBeforeWithClockSkew(new Date()),
    notAfter: getNotAfterWithClockSkew(caExpiration()),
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
  return { certificate, privateKey: exportPkcs8(keys.privateKey) };
};

// RSA key generation is CPU heavy, so it runs before the transaction; a request that loses the race discards it.
const generateCaMaterial = async (orgId: string, { encryptor }: TCipherPair): Promise<TOrgGatewayCaMaterial> => {
  const alg = keyAlgorithmToAlgCfg(CertKeyAlgorithm.RSA_2048);
  const rootKeys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
  const root = await x509.X509CertificateGenerator.createSelfSigned({
    name: `O=${orgId},CN=Infisical Gateway Root CA`,
    serialNumber: createSerialNumber(),
    notBefore: getNotBeforeWithClockSkew(new Date()),
    notAfter: getNotAfterWithClockSkew(caExpiration()),
    signingAlgorithm: alg,
    keys: rootKeys,
    extensions: [
      // eslint-disable-next-line no-bitwise
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
      await x509.SubjectKeyIdentifierExtension.create(rootKeys.publicKey)
    ]
  });
  const server = await issueIntermediateCa({ orgId, commonName: "Infisical Gateway Server CA", root, rootKeys, alg });
  const client = await issueIntermediateCa({ orgId, commonName: "Infisical Gateway Client CA", root, rootKeys, alg });

  const encrypt = (plainText: Buffer) => encryptor({ plainText }).cipherTextBlob;
  const rootChain = Buffer.from(constructPemChain([root]));
  return {
    encryptedRootGatewayCaPrivateKey: encrypt(exportPkcs8(rootKeys.privateKey)),
    encryptedRootGatewayCaCertificate: encrypt(Buffer.from(root.rawData)),
    encryptedGatewayServerCaPrivateKey: encrypt(server.privateKey),
    encryptedGatewayServerCaCertificate: encrypt(Buffer.from(server.certificate.rawData)),
    encryptedGatewayServerCaCertificateChain: encrypt(rootChain),
    encryptedGatewayClientCaPrivateKey: encrypt(client.privateKey),
    encryptedGatewayClientCaCertificate: encrypt(Buffer.from(client.certificate.rawData)),
    encryptedGatewayClientCaCertificateChain: encrypt(rootChain)
  };
};

const decryptCas = (ca: OrgGatewayCa, { decryptor }: TCipherPair): TOrgGatewayCas => {
  const decrypt = (cipherTextBlob: Buffer) => decryptor({ cipherTextBlob });
  return {
    rootGatewayCaPrivateKey: decrypt(ca.encryptedRootGatewayCaPrivateKey),
    rootGatewayCaCertificate: decrypt(ca.encryptedRootGatewayCaCertificate),
    gatewayServerCaPrivateKey: decrypt(ca.encryptedGatewayServerCaPrivateKey),
    gatewayServerCaCertificate: decrypt(ca.encryptedGatewayServerCaCertificate),
    gatewayServerCaCertificateChain: decrypt(ca.encryptedGatewayServerCaCertificateChain),
    gatewayClientCaPrivateKey: decrypt(ca.encryptedGatewayClientCaPrivateKey),
    gatewayClientCaCertificate: decrypt(ca.encryptedGatewayClientCaCertificate),
    gatewayClientCaCertificateChain: decrypt(ca.encryptedGatewayClientCaCertificateChain)
  };
};

export class OrgGatewayCaService implements TOrgGatewayCaService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TGatewayStores>,
    private readonly orgGatewayCaStore: TOrgGatewayCaStore,
    private readonly kmsDataKeyService: TKmsDataKeyService
  ) {}

  async getOrgCas(orgId: string): Promise<TOrgGatewayCas> {
    const cipher = await this.kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });

    // Primary, as legacy: a lagging replica would send concurrent first connects of a new org off to generate keys
    // the lock then throws away.
    const existing = await this.orgGatewayCaStore.findByOrg(orgId, { readFrom: ReadFrom.Primary });
    if (existing) return decryptCas(existing, cipher);

    const material = await generateCaMaterial(orgId, cipher);
    const ca = await this.transactionRunner.run(async ({ stores }) => {
      await stores.gatewayLocks.orgGatewayCaInit(orgId);
      // Re-read under the lock: a request that waited on it must use the set the first one stored.
      const locked = await stores.orgGatewayCaStore.findByOrg(orgId, { readFrom: ReadFrom.Primary });
      if (locked) return locked;

      const created = OrgGatewayCa.create({ orgId, ...material });
      await stores.orgGatewayCaStore.insert(created);
      return created;
    });
    return decryptCas(ca, cipher);
  }

  async findOrgCas(orgId: string): Promise<TOrgGatewayCaHandle | null> {
    const ca = await this.orgGatewayCaStore.findByOrg(orgId);
    if (!ca) return null;
    return {
      decryptForClientIssuance: async () => {
        const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
          type: KmsDataKey.Organization,
          orgId
        });
        const decrypt = (cipherTextBlob: Buffer) => decryptor({ cipherTextBlob });
        return {
          rootGatewayCaCertificate: decrypt(ca.encryptedRootGatewayCaCertificate),
          gatewayServerCaCertificate: decrypt(ca.encryptedGatewayServerCaCertificate),
          gatewayClientCaCertificate: decrypt(ca.encryptedGatewayClientCaCertificate),
          gatewayClientCaPrivateKey: decrypt(ca.encryptedGatewayClientCaPrivateKey)
        };
      }
    };
  }
}
