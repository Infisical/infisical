import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../../../ce/models/app-connection-create-fields";
import { AppConnectionProvider } from "../../../../ce/models/app-connection-enums";
import { ChefConnectionSchema, ValidateChefConnectionCredentialsSchema } from "./chef-connection-schemas";

export type TChefConnection = z.infer<typeof ChefConnectionSchema>;

export type TChefConnectionInput = z.infer<typeof ValidateChefConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Chef;
  };

export type TValidateChefConnectionCredentialsSchema = typeof ValidateChefConnectionCredentialsSchema;

export type TChefConnectionConfig = DiscriminativePick<
  TChefConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};

export type TChefDataBag = {
  name: string;
};

export type TChefDataBagItem = {
  name: string;
};

export type TGetChefDataBagItem = {
  serverUrl?: string;
  userName: string;
  privateKey: string;
  orgName: string;
  dataBagName: string;
  dataBagItemName: string;
  gatewayId?: string | null;
};
