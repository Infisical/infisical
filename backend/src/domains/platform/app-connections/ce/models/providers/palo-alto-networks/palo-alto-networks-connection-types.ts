import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  PaloAltoNetworksConnectionSchema,
  ValidatePaloAltoNetworksConnectionCredentialsSchema
} from "./palo-alto-networks-connection-schemas";

export type TPaloAltoNetworksConnection = z.infer<typeof PaloAltoNetworksConnectionSchema>;

export type TPaloAltoNetworksConnectionInput = z.infer<typeof ValidatePaloAltoNetworksConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.PaloAltoNetworks;
  };

export type TValidatePaloAltoNetworksConnectionCredentialsSchema =
  typeof ValidatePaloAltoNetworksConnectionCredentialsSchema;

export type TPaloAltoNetworksConnectionConfig = DiscriminativePick<
  TPaloAltoNetworksConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
