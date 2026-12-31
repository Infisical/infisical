import { BitbucketDataSourceConfigSchema } from "../../models/providers/bitbucket/bitbucket-secret-scanning-schemas";
import { SecretScanningDataSource } from "../../models/secret-scanning-enums";
import {
  BaseCreateSecretScanningDataSourceSchema,
  BaseUpdateSecretScanningDataSourceSchema
} from "./secret-scanning-data-source-schemas";

export const CreateBitbucketDataSourceSchema = BaseCreateSecretScanningDataSourceSchema({
  type: SecretScanningDataSource.Bitbucket,
  isConnectionRequired: true
})
  .extend({
    config: BitbucketDataSourceConfigSchema
  })
  .describe(
    JSON.stringify({
      title: "Bitbucket"
    })
  );

export const UpdateBitbucketDataSourceSchema = BaseUpdateSecretScanningDataSourceSchema(
  SecretScanningDataSource.Bitbucket
)
  .extend({
    config: BitbucketDataSourceConfigSchema.optional()
  })
  .describe(
    JSON.stringify({
      title: "Bitbucket"
    })
  );
