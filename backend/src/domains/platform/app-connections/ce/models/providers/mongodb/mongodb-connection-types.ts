import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { MongoDBConnectionSchema, ValidateMongoDBConnectionCredentialsSchema } from "./mongodb-connection-schemas";

export type TMongoDBConnection = z.infer<typeof MongoDBConnectionSchema>;

export type TMongoDBConnectionInput = z.infer<typeof ValidateMongoDBConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.MongoDB;
  };

export type TValidateMongoDBConnectionCredentialsSchema = typeof ValidateMongoDBConnectionCredentialsSchema;

export type TMongoDBConnectionConfig = DiscriminativePick<TMongoDBConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};
