import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  KempLoadMasterConnectionSchema,
  ValidateKempLoadMasterConnectionCredentialsSchema
} from "./kemp-loadmaster-connection-schemas";

export type TKempLoadMasterConnection = z.infer<typeof KempLoadMasterConnectionSchema>;

export type TKempLoadMasterConnectionInput = z.infer<typeof ValidateKempLoadMasterConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.KempLoadMaster;
  };

export type TValidateKempLoadMasterConnectionCredentialsSchema =
  typeof ValidateKempLoadMasterConnectionCredentialsSchema;

export type TKempLoadMasterConnectionConfig = DiscriminativePick<
  TKempLoadMasterConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
