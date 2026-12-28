import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const MONGODB_CREDENTIALS_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "MongoDB Credentials",
  type: SecretRotation.MongoDBCredentials,
  connection: AppConnectionProvider.MongoDB,
  template: {
    createUserStatement: `use [DATABASE_NAME]
db.createUser({
  user: "infisical_user_1",
  pwd: "temporary_password",
  roles: [{ role: "readWrite", db: "[DATABASE_NAME]" }]
})

db.createUser({
  user: "infisical_user_2",
  pwd: "temporary_password",
  roles: [{ role: "readWrite", db: "[DATABASE_NAME]" }]
})`,
    secretsMapping: {
      username: "MONGODB_DB_USERNAME",
      password: "MONGODB_DB_PASSWORD"
    }
  }
};
