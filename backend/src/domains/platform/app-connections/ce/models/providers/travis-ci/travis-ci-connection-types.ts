import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { TravisCIConnectionSchema, ValidateTravisCIConnectionCredentialsSchema } from "./travis-ci-connection-schemas";

export type TTravisCIConnection = z.infer<typeof TravisCIConnectionSchema>;

export type TTravisCIConnectionInput = z.infer<typeof ValidateTravisCIConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.TravisCI;
  };

export type TValidateTravisCIConnectionCredentialsSchema = typeof ValidateTravisCIConnectionCredentialsSchema;

export type TTravisCIConnectionConfig = DiscriminativePick<
  TTravisCIConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TravisCIRepository = {
  id: string;
  name: string;
  slug: string;
};

export type TravisCIBranch = {
  name: string;
  isDefault: boolean;
};
