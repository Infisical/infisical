import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { AwsConnectionSchema, ValidateAwsConnectionCredentialsSchema } from "./aws-connection-schemas";

export type TAwsConnection = z.infer<typeof AwsConnectionSchema>;

export type TAwsConnectionInput = z.infer<typeof ValidateAwsConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.AWS;
  };

export type TValidateAwsConnectionCredentialsSchema = typeof ValidateAwsConnectionCredentialsSchema;

export type TAwsConnectionConfig = DiscriminativePick<TAwsConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
  projectId?: string | null;
  version?: number;
  projectType?: string;
};
