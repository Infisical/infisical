import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { RenderConnectionSchema, ValidateRenderConnectionCredentialsSchema } from "./render-connection-schema";

export type TRenderConnection = z.infer<typeof RenderConnectionSchema>;

export type TRenderConnectionInput = z.infer<typeof ValidateRenderConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Render;
  };

export type TValidateRenderConnectionCredentialsSchema = typeof ValidateRenderConnectionCredentialsSchema;

export type TRenderConnectionConfig = DiscriminativePick<TRenderConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};

export type TRenderService = {
  name: string;
  id: string;
};

export type TRawRenderService = {
  cursor: string;
  service: {
    id: string;
    name: string;
  };
};

export type TRenderEnvironmentGroup = {
  name: string;
  id: string;
};

export type TRawRenderEnvironmentGroup = {
  cursor: string;
  envGroup: {
    id: string;
    name: string;
  };
};
