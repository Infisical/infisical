import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const LDAP_PASSWORD_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "LDAP Password",
  type: SecretRotation.LdapPassword,
  connection: AppConnectionProvider.LDAP,
  template: {
    secretsMapping: {
      dn: "LDAP_DN",
      password: "LDAP_PASSWORD"
    }
  }
};
