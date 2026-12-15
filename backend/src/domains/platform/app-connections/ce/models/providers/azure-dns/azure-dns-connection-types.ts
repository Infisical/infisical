import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { AzureDnsConnectionSchema, ValidateAzureDnsConnectionCredentialsSchema } from "./azure-dns-connection-schema";

export type TAzureDnsConnection = z.infer<typeof AzureDnsConnectionSchema>;

export type TAzureDnsConnectionInput = z.infer<typeof ValidateAzureDnsConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.AzureDNS;
  };

export type TValidateAzureDnsConnectionCredentialsSchema = typeof ValidateAzureDnsConnectionCredentialsSchema;

export type TAzureDnsConnectionConfig = DiscriminativePick<
  TAzureDnsConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
  projectId?: string | null;
  connection?: { id: string; name: string };
};

export type TAzureDnsZone = {
  id: string;
  name: string;
};
