import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { JenkinsConnectionSchema, ValidateJenkinsConnectionCredentialsSchema } from "./jenkins-connection-schemas";

export type TJenkinsConnection = z.infer<typeof JenkinsConnectionSchema>;

export type TJenkinsConnectionInput = z.infer<typeof ValidateJenkinsConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Jenkins;
  };

export type TValidateJenkinsConnectionCredentialsSchema = typeof ValidateJenkinsConnectionCredentialsSchema;

export type TJenkinsConnectionConfig = DiscriminativePick<
  TJenkinsConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
>;

export type TJenkinsRequestConfig = Pick<TJenkinsConnectionConfig, "credentials" | "gatewayId" | "gatewayPoolId">;

export type TJenkinsFolder = {
  fullName: string;
};
