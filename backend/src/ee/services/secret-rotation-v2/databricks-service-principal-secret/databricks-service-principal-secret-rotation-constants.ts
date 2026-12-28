import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const DATABRICKS_SERVICE_PRINCIPAL_SECRET_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "Databricks Service Principal Secret",
  type: SecretRotation.DatabricksServicePrincipalSecret,
  connection: AppConnectionProvider.Databricks,
  template: {
    secretsMapping: {
      clientId: "DATABRICKS_CLIENT_ID",
      clientSecret: "DATABRICKS_CLIENT_SECRET"
    }
  }
};
