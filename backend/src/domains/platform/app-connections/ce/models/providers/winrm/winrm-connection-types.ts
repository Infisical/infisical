import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { ValidateWinRMConnectionCredentialsSchema, WinRMConnectionSchema } from "./winrm-connection-schemas";

export type TWinRMConnection = z.infer<typeof WinRMConnectionSchema>;

export type TWinRMConnectionInput = z.infer<typeof ValidateWinRMConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.WinRM;
  };

export type TValidateWinRMConnectionCredentialsSchema = typeof ValidateWinRMConnectionCredentialsSchema;

export type TWinRMConnectionConfig = DiscriminativePick<
  TWinRMConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
>;
