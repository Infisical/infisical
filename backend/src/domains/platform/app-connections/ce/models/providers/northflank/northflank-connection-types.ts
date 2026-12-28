import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  NorthflankConnectionSchema,
  ValidateNorthflankConnectionCredentialsSchema
} from "./northflank-connection-schemas";

export type TNorthflankConnection = z.infer<typeof NorthflankConnectionSchema>;

export type TNorthflankConnectionInput = z.infer<typeof ValidateNorthflankConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Northflank;
  };

export type TValidateNorthflankConnectionCredentialsSchema = typeof ValidateNorthflankConnectionCredentialsSchema;

export type TNorthflankConnectionConfig = DiscriminativePick<
  TNorthflankConnection,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TNorthflankProject = {
  id: string;
  name: string;
};

export type TNorthflankSecretGroup = {
  id: string;
  name: string;
};
