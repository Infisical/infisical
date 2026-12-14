import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  AwsConnectionSchema,
  CreateAwsConnectionSchema,
  ValidateAwsConnectionCredentialsSchema
} from "./aws-connection-schemas";

export type TAwsConnection = z.infer<typeof AwsConnectionSchema>;

export type TAwsConnectionInput = z.infer<typeof CreateAwsConnectionSchema> & {
  app: AppConnectionProvider.AWS;
};

export type TValidateAwsConnectionCredentialsSchema = typeof ValidateAwsConnectionCredentialsSchema;

export type TAwsConnectionConfig = DiscriminativePick<TAwsConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
  projectId?: string | null;
  version?: number;
  projectType?: string;
};
