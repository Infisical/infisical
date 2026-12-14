import RE2 from "re2";
import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider, AWSRegion } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { S3CompatibleConnectionMethod, S3CompatibleProvider } from "./s3-compatible-connection-enums";

const AWS_S3_HOSTNAME = new RE2(/^s3\.([a-z0-9-]+)\.amazonaws\.com$/);
// the optional label is the bucket jurisdiction (eu, us, fedramp)
const R2_HOSTNAME = new RE2(/^[a-f0-9]{32}(\.[a-z]+)?\.r2\.cloudflarestorage\.com$/);
const OCI_HOSTNAME = new RE2(
  /^[a-z0-9-]+\.compat\.objectstorage\.([a-z0-9-]+)\.(?:oraclecloud\.com|oci\.customer-oci\.com)$/
);
const STORAGE_HOSTNAME = new RE2(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/);
const SIGNING_REGION = new RE2(/^[a-zA-Z0-9_-]+$/);
// MinIO and most other S3-compatible servers accept this region unless configured otherwise
const DEFAULT_CUSTOM_HOSTNAME_REGION = "us-east-1";

const isStorageHostname = (hostname: string) => {
  try {
    return STORAGE_HOSTNAME.test(hostname) && new URL(`https://${hostname}`).host === hostname;
  } catch {
    return false;
  }
};

export const StorageHostnameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253, "Hostname cannot exceed 253 characters")
  .refine(isStorageHostname, "Enter a hostname, with a port if it isn't 443, such as minio.example.com:9000");

export const S3_COMPATIBLE_PROVIDER_MAP: Record<
  Exclude<S3CompatibleProvider, S3CompatibleProvider.Custom>,
  {
    name: string;
    endpointExample: string;
    getSigningRegion: (hostname: string) => string | null;
  }
> = {
  [S3CompatibleProvider.AwsS3]: {
    name: "AWS S3",
    endpointExample: "https://s3.<region>.amazonaws.com",
    getSigningRegion: (hostname) => {
      const region = AWS_S3_HOSTNAME.exec(hostname)?.[1];
      return region && (Object.values(AWSRegion) as string[]).includes(region) ? region : null;
    }
  },
  [S3CompatibleProvider.CloudflareR2]: {
    name: "Cloudflare R2",
    endpointExample: "https://<account-id>.r2.cloudflarestorage.com",
    getSigningRegion: (hostname) => (R2_HOSTNAME.test(hostname) ? "auto" : null)
  },
  [S3CompatibleProvider.GoogleCloudStorage]: {
    name: "Google Cloud Storage",
    endpointExample: "https://storage.googleapis.com",
    getSigningRegion: (hostname) => (hostname === "storage.googleapis.com" ? "auto" : null)
  },
  [S3CompatibleProvider.OciObjectStorage]: {
    name: "OCI Object Storage",
    endpointExample: "https://<namespace>.compat.objectstorage.<region>.oraclecloud.com",
    getSigningRegion: (hostname) => OCI_HOSTNAME.exec(hostname)?.[1] ?? null
  }
};

const parseEndpointUrl = (endpoint: string) => {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
};

export const parseS3CompatibleEndpoint = (
  endpoint: string,
  allowedStorageHostnames: string[],
  customHostRegion?: string
) => {
  const url = parseEndpointUrl(endpoint);
  if (!url) return null;

  if (!url.port) {
    for (const provider of Object.keys(S3_COMPATIBLE_PROVIDER_MAP) as (keyof typeof S3_COMPATIBLE_PROVIDER_MAP)[]) {
      const region = S3_COMPATIBLE_PROVIDER_MAP[provider].getSigningRegion(url.hostname);
      if (region) return { provider, region, origin: url.origin };
    }
  }

  if (allowedStorageHostnames.includes(url.host)) {
    return {
      provider: S3CompatibleProvider.Custom,
      region: customHostRegion ?? DEFAULT_CUSTOM_HOSTNAME_REGION,
      origin: url.origin
    };
  }
  return null;
};

export const S3_COMPATIBLE_ENDPOINT_ERROR = `Endpoint must be the S3 API endpoint of a supported provider, without a bucket name: ${Object.values(
  S3_COMPATIBLE_PROVIDER_MAP
)
  .map(({ name, endpointExample }) => `${endpointExample} (${name})`)
  .join(", ")}, or a hostname allowed in the Server Console`;

export const S3CompatibleConnectionAccessKeyCredentialsSchema = z.object({
  endpoint: z
    .string()
    .trim()
    .min(1, "Endpoint required")
    .max(256, "Endpoint cannot exceed 256 characters")
    .refine((endpoint) => Boolean(parseEndpointUrl(endpoint)), "Endpoint must be an HTTPS URL without a bucket name")
    .describe(AppConnections.CREDENTIALS.S3_COMPATIBLE.endpoint),
  accessKeyId: z
    .string()
    .trim()
    .min(1, "Access Key ID required")
    .max(256, "Access Key ID cannot exceed 256 characters")
    .describe(AppConnections.CREDENTIALS.S3_COMPATIBLE.accessKeyId),
  secretAccessKey: z
    .string()
    .trim()
    .min(1, "Secret Access Key required")
    .max(256, "Secret Access Key cannot exceed 256 characters")
    .describe(AppConnections.CREDENTIALS.S3_COMPATIBLE.secretAccessKey),
  region: z
    .string()
    .trim()
    .max(64, "Region cannot exceed 64 characters")
    .refine(
      (region) => SIGNING_REGION.test(region),
      "Region can only contain letters, numbers, hyphens and underscores"
    )
    .optional()
    .describe(AppConnections.CREDENTIALS.S3_COMPATIBLE.region)
});

const BaseS3CompatibleConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.S3Compatible)
});

export const S3CompatibleConnectionSchema = BaseS3CompatibleConnectionSchema.extend({
  method: z.literal(S3CompatibleConnectionMethod.AccessKey),
  credentials: S3CompatibleConnectionAccessKeyCredentialsSchema
});

export const SanitizedS3CompatibleConnectionSchema = z.discriminatedUnion("method", [
  BaseS3CompatibleConnectionSchema.extend({
    method: z.literal(S3CompatibleConnectionMethod.AccessKey),
    credentials: S3CompatibleConnectionAccessKeyCredentialsSchema.pick({
      endpoint: true,
      accessKeyId: true,
      region: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.S3Compatible]} (Access Key)` }))
]);

export const ValidateS3CompatibleConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(S3CompatibleConnectionMethod.AccessKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.S3Compatible).method),
    credentials: S3CompatibleConnectionAccessKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.S3Compatible).credentials
    )
  })
]);

export const CreateS3CompatibleConnectionSchema = ValidateS3CompatibleConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.S3Compatible)
);

export const UpdateS3CompatibleConnectionSchema = z
  .object({
    credentials: S3CompatibleConnectionAccessKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.S3Compatible).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.S3Compatible));

export const S3CompatibleConnectionListItemSchema = z
  .object({
    name: z.literal("S3-Compatible Storage"),
    app: z.literal(AppConnectionProvider.S3Compatible),
    methods: z.nativeEnum(S3CompatibleConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.S3Compatible] }));
