import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { CircleCIConnectionSchema, ValidateCircleCIConnectionCredentialsSchema } from "./circleci-connection-schemas";

export type TCircleCIConnection = z.infer<typeof CircleCIConnectionSchema>;

export type TCircleCIConnectionInput = z.infer<typeof ValidateCircleCIConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.CircleCI;
  };

export type TValidateCircleCIConnectionCredentialsSchema = typeof ValidateCircleCIConnectionCredentialsSchema;

export type TCircleCIConnectionConfig = DiscriminativePick<
  TCircleCIConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TCircleCIProject = {
  name: string;
  id: string;
};

export type TCircleCIOrganization = {
  name: string;
  projects: TCircleCIProject[];
};
