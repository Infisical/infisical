import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  ValidateVenafiTppConnectionCredentialsSchema,
  VenafiTppConnectionSchema
} from "./venafi-tpp-connection-schemas";

export type TVenafiTppConnection = z.infer<typeof VenafiTppConnectionSchema>;

export type TVenafiTppConnectionInput = z.infer<typeof ValidateVenafiTppConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.VenafiTpp;
  };

export type TValidateVenafiTppConnectionCredentialsSchema = typeof ValidateVenafiTppConnectionCredentialsSchema;

export type TVenafiTppConnectionConfig = DiscriminativePick<
  TVenafiTppConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
