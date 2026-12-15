import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  SshConnectionConfigurationSchema,
  SshConnectionSchema,
  ValidateSshConnectionCredentialsSchema
} from "./ssh-connection-schemas";

export type TSshConnection = z.infer<typeof SshConnectionSchema>;

export type TSshConnectionInput = z.infer<typeof ValidateSshConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.SSH;
  };

export type TSshConnectionConfiguration = z.infer<typeof SshConnectionConfigurationSchema>;

export type TValidateSshConnectionCredentialsSchema = typeof ValidateSshConnectionCredentialsSchema;

export type TSshConnectionConfig = DiscriminativePick<
  TSshConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
