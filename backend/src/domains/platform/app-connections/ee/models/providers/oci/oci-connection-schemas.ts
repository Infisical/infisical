import z from "zod";

import { AppConnections } from "../../../../ce/models/app-connection-api-docs";
import { AppConnectionProvider } from "../../../../ce/models/app-connection-enums";
import { BaseAppConnectionSchema } from "../../../../ce/models/app-connection-schemas";
import { OCIConnectionMethod } from "./oci-connection-enums";

export const OCIConnectionAccessTokenCredentialsSchema = z.object({
  userOcid: z.string().trim().min(1, "User OCID required").describe(AppConnections.CREDENTIALS.OCI.userOcid),
  tenancyOcid: z.string().trim().min(1, "Tenancy OCID required").describe(AppConnections.CREDENTIALS.OCI.tenancyOcid),
  region: z.string().trim().min(1, "Region required").describe(AppConnections.CREDENTIALS.OCI.region),
  fingerprint: z.string().trim().min(1, "Fingerprint required").describe(AppConnections.CREDENTIALS.OCI.fingerprint),
  privateKey: z.string().trim().min(1, "Private Key required").describe(AppConnections.CREDENTIALS.OCI.privateKey)
});

export const BaseOCIConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.OCI) });

export const OCIConnectionSchema = BaseOCIConnectionSchema.extend({
  method: z.literal(OCIConnectionMethod.AccessKey),
  credentials: OCIConnectionAccessTokenCredentialsSchema
});

export const ValidateOCIConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal(OCIConnectionMethod.AccessKey).describe(AppConnections.CREATE(AppConnectionProvider.OCI).method),
    credentials: OCIConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.OCI).credentials
    )
  })
]);
