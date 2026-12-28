import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../../../ce/models/app-connection-create-fields";
import { AppConnectionProvider } from "../../../../ce/models/app-connection-enums";
import { OCIConnectionSchema, ValidateOCIConnectionCredentialsSchema } from "./oci-connection-schemas";

export type TOCIConnection = z.infer<typeof OCIConnectionSchema>;

export type TOCIConnectionInput = z.infer<typeof ValidateOCIConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.OCI;
  };

export type TValidateOCIConnectionCredentialsSchema = typeof ValidateOCIConnectionCredentialsSchema;

export type TOCIConnectionConfig = DiscriminativePick<TOCIConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};
