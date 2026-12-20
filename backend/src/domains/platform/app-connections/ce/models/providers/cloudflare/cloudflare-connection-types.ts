import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { CloudflareR2Jurisdiction } from "./cloudflare-connection-enum";
import {
  CloudflareConnectionSchema,
  ValidateCloudflareConnectionCredentialsSchema
} from "./cloudflare-connection-schema";

export type TCloudflareConnection = z.infer<typeof CloudflareConnectionSchema>;

export type TCloudflareConnectionInput = z.infer<typeof ValidateCloudflareConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.Cloudflare;
  };

export type TValidateCloudflareConnectionCredentialsSchema = typeof ValidateCloudflareConnectionCredentialsSchema;

export type TCloudflareConnectionConfig = DiscriminativePick<
  TCloudflareConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TCloudflarePagesProject = {
  id: string;
  name: string;
};

export type TCloudflareWorkersScript = {
  id: string;
};

export type TCloudflareWorkersPreview = {
  id: string;
  name: string;
};

export type TCloudflareWorkersBuildTrigger = {
  id: string;
  name: string;
  branches: string[];
};

/** Cloudflare returns a secret's value as null; only plain build variables come back readable. */
export type TCloudflareWorkersBuildVariable = {
  is_secret: boolean;
  value: string | null;
};

export type TCloudflareSecretsStore = {
  id: string;
  name: string;
};

export type TCloudflareZone = {
  id: string;
  name: string;
};

export type TCloudflarePermissionGroup = {
  id: string;
  name: string;
  // the resource types this permission group can be attached to, e.g. "com.cloudflare.api.account.zone"
  scopes: string[];
};

/** Name and jurisdiction together identify a bucket, and are all a token policy needs to grant it. */
export type TCloudflareR2Bucket = {
  name: string;
  jurisdiction: CloudflareR2Jurisdiction;
};

/** Raw shape returned by Cloudflare's `GET /accounts/:id/r2/buckets` list endpoint. */
export type TCloudflareR2BucketsApiResponse = {
  result: {
    buckets?: {
      name: string;
      jurisdiction?: string;
    }[];
  } | null;
  result_info?: { cursor?: string };
};

/** The `{ success, errors }` envelope every Cloudflare API response carries. */
export type TCloudflareApiResponse = {
  result?: unknown;
  success?: boolean;
  errors?: Array<{ code: number; message: string }>;
  messages?: string[];
};

export type TCloudflareCreateTokenResponse = {
  result: {
    id: string;
    name: string;
    value: string;
    status: string;
  } | null;
};

export type TCloudflareVerifyTokenResponse = {
  success: boolean;
  result: {
    id: string;
    status: string;
  } | null;
};

export type TCloudflareSecretsStoreSecret = {
  id: string;
  name: string;
};

export type TCloudflareSecretsStoreQuotaResponse = {
  result: { secrets: { quota: number; usage: number } };
};

export type TCloudflareCustomCertificate = {
  id: string;
  hosts: string[];
  issuer: string;
  signature: string;
  status: string;
  bundle_method: string;
  zone_id: string;
  uploaded_on: string;
  modified_on: string;
  expires_on: string;
  priority: number;
};

export type TCloudflareCustomCertificatesPage = {
  result: TCloudflareCustomCertificate[];
  result_info: { page: number; per_page: number; total_pages: number; total_count: number };
};

export type TCloudflareWorkersScriptBinding = { type: string; name: string; text?: string; json?: string };

export type TCloudflareWorkersVersion = { id: string; bindings?: { type: string; name: string }[] };

export type TCloudflareWorkersDeployment = { id: string; env?: Record<string, { type: string }> };

export type TCloudflarePagesEnvVar = { type: string; value: string };
