import { TableName } from "@app/db/schemas";
import { TStoreConnection } from "@app/domains/lib/data-access";
import { RootKeyValueTable, TRootKeyReencryptor } from "@app/domains/platform/kms-core/ce/module";

// The instance relay CAs' root key values, for root key re-encryption.
export const instanceRelayCaRootKeyValueTable = (connection: TStoreConnection): TRootKeyReencryptor =>
  new RootKeyValueTable(connection, TableName.InstanceRelayConfig, [
    "encryptedRootRelayPkiCaPrivateKey",
    "encryptedRootRelayPkiCaCertificate",
    "encryptedInstanceRelayPkiCaPrivateKey",
    "encryptedInstanceRelayPkiCaCertificate",
    "encryptedInstanceRelayPkiCaCertificateChain",
    "encryptedInstanceRelayPkiClientCaPrivateKey",
    "encryptedInstanceRelayPkiClientCaCertificate",
    "encryptedInstanceRelayPkiClientCaCertificateChain",
    "encryptedInstanceRelayPkiServerCaPrivateKey",
    "encryptedInstanceRelayPkiServerCaCertificate",
    "encryptedInstanceRelayPkiServerCaCertificateChain",
    "encryptedOrgRelayPkiCaPrivateKey",
    "encryptedOrgRelayPkiCaCertificate",
    "encryptedOrgRelayPkiCaCertificateChain",
    "encryptedInstanceRelaySshClientCaPrivateKey",
    "encryptedInstanceRelaySshClientCaPublicKey",
    "encryptedInstanceRelaySshServerCaPrivateKey",
    "encryptedInstanceRelaySshServerCaPublicKey"
  ]);
