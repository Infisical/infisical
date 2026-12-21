import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { SmbConnectionSchema, ValidateSmbConnectionCredentialsSchema } from "./smb-connection-schemas";

export type TSmbConnection = z.infer<typeof SmbConnectionSchema>;

export type TSmbConnectionInput = z.infer<typeof ValidateSmbConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.SMB;
  };

export type TValidateSmbConnectionCredentialsSchema = typeof ValidateSmbConnectionCredentialsSchema;

export type TSmbConnectionConfig = DiscriminativePick<
  TSmbConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
