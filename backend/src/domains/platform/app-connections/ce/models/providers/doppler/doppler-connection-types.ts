import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { DopplerConnectionSchema, ValidateDopplerConnectionCredentialsSchema } from "./doppler-connection-schema";

export type TDopplerConnection = z.infer<typeof DopplerConnectionSchema>;

export type TDopplerConnectionInput = z.infer<typeof ValidateDopplerConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Doppler;
  };

export type TValidateDopplerConnectionCredentialsSchema = typeof ValidateDopplerConnectionCredentialsSchema;

export type TDopplerConnectionConfig = DiscriminativePick<TDopplerConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};

export type TDopplerProject = {
  id: string;
  slug: string;
  name: string;
  description?: string | null;
};

export type TDopplerEnvironment = {
  id: string;
  slug: string;
  name: string;
  project: string;
  initialFetchAt: string | null;
  createdAt: string;
};

export type TDopplerConfig = {
  name: string;
  root: boolean;
  locked: boolean;
  environment: string;
  project: string;
};

export type TDopplerSecret = {
  raw: string | null;
  computed: string | null;
};
