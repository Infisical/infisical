import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { SamlConfig } from "../../models/saml-config";
import type { TSamlConfigView } from "../saml/service";
import { orgCipher } from "./org-cipher";

// The config decrypted, with the values to enter in the identity provider. siteUrl is SITE_URL, which the identity
// provider posts assertions back to.
export const toSamlConfigView = async (
  kmsDataKeyService: TKmsDataKeyService,
  config: SamlConfig,
  siteUrl: string | undefined
): Promise<TSamlConfigView> => {
  const { decrypt } = await orgCipher(kmsDataKeyService, config.orgId);
  const record = config.toJSON();

  return {
    id: record.id,
    organization: record.orgId,
    orgId: record.orgId,
    authProvider: record.authProvider,
    isActive: record.isActive,
    entryPoint: decrypt(record.encryptedSamlEntryPoint),
    issuer: decrypt(record.encryptedSamlIssuer),
    cert: decrypt(record.encryptedSamlCertificate),
    lastUsed: record.lastUsed ?? null,
    enableGroupSync: record.enableGroupSync,
    mfaSignalAttribute: record.mfaSignalAttribute,
    mfaAuthnContexts: record.mfaAuthnContexts,
    mfaAttributeValues: record.mfaAttributeValues,
    acsUrl: `${siteUrl}/api/v1/sso/saml2/${record.id}`,
    spEntityId: siteUrl || ""
  };
};
