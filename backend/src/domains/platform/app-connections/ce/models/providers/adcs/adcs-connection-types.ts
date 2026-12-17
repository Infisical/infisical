import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { ADCSConnectionMethod } from "./adcs-connection-enums";
import {
  ADCSConnectionSchema,
  ADCSKerberosCredentialsSchema,
  ADCSUsernamePasswordCredentialsSchema,
  ValidateADCSConnectionCredentialsSchema
} from "./adcs-connection-schemas";

export type TADCSConnection = z.infer<typeof ADCSConnectionSchema>;

export type TADCSConnectionInput = z.infer<typeof ValidateADCSConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.ADCS;
  };

export type TValidateADCSConnectionCredentialsSchema = typeof ValidateADCSConnectionCredentialsSchema;

export type TADCSConnectionConfig = DiscriminativePick<
  TADCSConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
>;

export type TADCSUsernamePasswordCredentials = z.infer<typeof ADCSUsernamePasswordCredentialsSchema>;

export type TADCSKerberosCredentials = z.infer<typeof ADCSKerberosCredentialsSchema>;

export type TADCSConnectionAuth =
  | { method: ADCSConnectionMethod.UsernamePassword; credentials: TADCSUsernamePasswordCredentials }
  | { method: ADCSConnectionMethod.Kerberos; credentials: TADCSKerberosCredentials };

export type TADCSConnectionTarget = {
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
} & TADCSConnectionAuth;
