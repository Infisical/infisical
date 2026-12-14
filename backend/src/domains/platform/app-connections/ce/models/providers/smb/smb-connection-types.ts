import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateSmbConnectionSchema,
  SmbConnectionSchema,
  ValidateSmbConnectionCredentialsSchema
} from "./smb-connection-schemas";

export type TSmbConnection = z.infer<typeof SmbConnectionSchema>;

export type TSmbConnectionInput = z.infer<typeof CreateSmbConnectionSchema> & {
  app: AppConnectionProvider.SMB;
};

export type TValidateSmbConnectionCredentialsSchema = typeof ValidateSmbConnectionCredentialsSchema;

export type TSmbConnectionConfig = DiscriminativePick<
  TSmbConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
