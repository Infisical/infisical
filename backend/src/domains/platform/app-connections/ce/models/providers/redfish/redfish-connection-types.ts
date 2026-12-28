import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { RedfishConnectionSchema, ValidateRedfishConnectionCredentialsSchema } from "./redfish-connection-schemas";

export type TRedfishConnection = z.infer<typeof RedfishConnectionSchema>;

export type TRedfishConnectionInput = z.infer<typeof ValidateRedfishConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Redfish;
  };

export type TValidateRedfishConnectionCredentialsSchema = typeof ValidateRedfishConnectionCredentialsSchema;

export type TRedfishConnectionConfig = DiscriminativePick<
  TRedfishConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
