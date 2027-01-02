import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  DenoDeployConnectionSchema,
  ValidateDenoDeployConnectionCredentialsSchema
} from "./deno-deploy-connection-schemas";

export type TDenoDeployConnection = z.infer<typeof DenoDeployConnectionSchema>;

export type TDenoDeployConnectionInput = z.infer<typeof ValidateDenoDeployConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.DenoDeploy;
  };

export type TValidateDenoDeployConnectionCredentialsSchema = typeof ValidateDenoDeployConnectionCredentialsSchema;

export type TDenoDeployConnectionConfig = DiscriminativePick<
  TDenoDeployConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TDenoDeployApp = {
  id: string;
  slug: string;
};
