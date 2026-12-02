import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnection } from "../app-connection-enums";
import {
  CreateSentinelOneConnectionSchema,
  SentinelOneConnectionSchema,
  ValidateSentinelOneConnectionCredentialsSchema
} from "./sentinelone-connection-schemas";

export type TSentinelOneConnection = z.infer<typeof SentinelOneConnectionSchema>;

export type TSentinelOneConnectionInput = z.infer<typeof CreateSentinelOneConnectionSchema> & {
  app: AppConnection.SentinelOne;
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
  uuid: string | null;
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
