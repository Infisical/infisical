import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { UltraDNSConnectionSchema, ValidateUltraDNSConnectionCredentialsSchema } from "./ultradns-connection-schema";

export type TUltraDNSConnection = z.infer<typeof UltraDNSConnectionSchema>;

export type TUltraDNSConnectionInput = z.infer<typeof ValidateUltraDNSConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.UltraDNS;
  };

export type TValidateUltraDNSConnectionCredentialsSchema = typeof ValidateUltraDNSConnectionCredentialsSchema;

export type TUltraDNSConnectionConfig = DiscriminativePick<
  TUltraDNSConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TUltraDNSZone = {
  id: string;
  name: string;
};
