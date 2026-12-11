import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { LdapConfig } from "../../models/ldap-config";
import { TLdapServer } from "../dependencies";
import { orgCipher } from "./org-cipher";

// The server a config binds to, with its credentials and certificates decrypted.
export const decryptLdapServer = async (
  kmsDataKeyService: TKmsDataKeyService,
  config: LdapConfig
): Promise<Required<TLdapServer>> => {
  const { decrypt } = await orgCipher(kmsDataKeyService, config.orgId);
  return {
    url: config.url,
    bindDN: decrypt(config.encryptedBindDN),
    bindPass: decrypt(config.encryptedBindPass),
    caCert: decrypt(config.encryptedCaCertificate),
    clientCertificate: decrypt(config.encryptedClientCertificate),
    clientKeyCertificate: decrypt(config.encryptedClientKeyCertificate)
  };
};
