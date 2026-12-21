import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { OvhConnectionSchema, ValidateOvhConnectionCredentialsSchema } from "./ovh-connection-schemas";

export type TOvhConnection = z.infer<typeof OvhConnectionSchema>;

export type TOvhConnectionInput = z.infer<typeof ValidateOvhConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.OVH;
  };

export type TValidateOvhConnectionCredentialsSchema = typeof ValidateOvhConnectionCredentialsSchema;

export type TOvhConnectionConfig = DiscriminativePick<TOvhConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};
