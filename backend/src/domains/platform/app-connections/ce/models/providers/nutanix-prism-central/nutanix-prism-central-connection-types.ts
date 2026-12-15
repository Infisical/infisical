import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  NutanixPrismCentralConnectionSchema,
  ValidateNutanixPrismCentralConnectionCredentialsSchema
} from "./nutanix-prism-central-connection-schemas";

export type TNutanixPrismCentralConnection = z.infer<typeof NutanixPrismCentralConnectionSchema>;

export type TNutanixPrismCentralConnectionInput = z.infer<
  typeof ValidateNutanixPrismCentralConnectionCredentialsSchema
> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.NutanixPrismCentral;
  };

export type TValidateNutanixPrismCentralConnectionCredentialsSchema =
  typeof ValidateNutanixPrismCentralConnectionCredentialsSchema;

export type TNutanixPrismCentralConnectionConfig = DiscriminativePick<
  TNutanixPrismCentralConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
