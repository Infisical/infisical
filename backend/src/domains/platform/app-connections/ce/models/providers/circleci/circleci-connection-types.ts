import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CircleCIConnectionSchema,
  CreateCircleCIConnectionSchema,
  ValidateCircleCIConnectionCredentialsSchema
} from "./circleci-connection-schemas";

export type TCircleCIConnection = z.infer<typeof CircleCIConnectionSchema>;

export type TCircleCIConnectionInput = z.infer<typeof CreateCircleCIConnectionSchema> & {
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
