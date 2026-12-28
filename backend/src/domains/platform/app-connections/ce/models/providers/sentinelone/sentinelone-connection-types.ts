import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  SentinelOneConnectionSchema,
  ValidateSentinelOneConnectionCredentialsSchema
} from "./sentinelone-connection-schemas";

export type TSentinelOneConnection = z.infer<typeof SentinelOneConnectionSchema>;

export type TSentinelOneConnectionInput = z.infer<typeof ValidateSentinelOneConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.SentinelOne;
  };

export type TValidateSentinelOneConnectionCredentialsSchema = typeof ValidateSentinelOneConnectionCredentialsSchema;

export type TSentinelOneConnectionConfig = DiscriminativePick<
  TSentinelOneConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TSentinelOneAgent = {
  id: string;
  serialNumber: string;
  computerName: string | null;
  modelName: string | null;
  osType: string | null;
  osName: string | null;
  osRevision: string | null;
  isActive: boolean | null;
  infected: boolean | null;
  activeThreats: number | null;
  operationalState: string | null;
  encryptedApplications: boolean | null;
  lastActiveDate: string | null;
};
