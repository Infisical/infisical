import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const SALESFORCE_OAUTH_CREDENTIALS_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "Salesforce OAuth Credentials",
  type: SecretRotation.SalesforceOauthCredentials,
  connection: AppConnectionProvider.Salesforce,
  template: {
    secretsMapping: {
      consumerKey: "SALESFORCE_CONSUMER_KEY",
      consumerSecret: "SALESFORCE_CONSUMER_SECRET"
    }
  }
};
