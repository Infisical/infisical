import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { OnaConnectionSchema, ValidateOnaConnectionCredentialsSchema } from "./ona-connection-schemas";

export type TOnaConnection = z.infer<typeof OnaConnectionSchema>;

export type TOnaConnectionInput = z.infer<typeof ValidateOnaConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Ona;
  };

export type TValidateOnaConnectionCredentialsSchema = typeof ValidateOnaConnectionCredentialsSchema;

export type TOnaConnectionConfig = DiscriminativePick<TOnaConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};

export type TOnaProject = {
  id: string;
  name: string;
};

export type TOnaRawProject = {
  id: string;
  metadata?: {
    name?: string;
  };
};

export type TOnaProjectListResponse = {
  projects: TOnaRawProject[];
  pagination?: {
    nextToken?: string;
  };
};
