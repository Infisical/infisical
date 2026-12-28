import RE2 from "re2";
import { z } from "zod";

import { ResourceAuthMethodType } from "../models/auth-method";

export { validateAccountIds, validatePrincipalArns } from "@app/lib/credential-checks/aws";

const AwsAuthMethodConfigSchema = z.object({
  id: z.string().uuid(),
  allowedPrincipalArns: z.string(),
  allowedAccountIds: z.string(),
  createdAt: z.date(),
  updatedAt: z.date()
});

const GcpAuthMethodConfigSchema = z.object({
  id: z.string().uuid(),
  type: z.string(),
  allowedServiceAccounts: z.string(),
  allowedProjects: z.string(),
  allowedZones: z.string(),
  createdAt: z.date(),
  updatedAt: z.date()
});

const KubernetesAuthMethodConfigSchema = z.object({
  id: z.string().uuid(),
  kubernetesHost: z.string(),
  tokenReviewMode: z.string(),
  gatewayId: z.string().nullable(),
  gatewayPoolId: z.string().nullable(),
  allowedNamespaces: z.string(),
  allowedNames: z.string(),
  allowedAudience: z.string(),
  verifyTlsCertificate: z.boolean(),
  caCertificate: z.string(),
  hasTokenReviewerJwt: z.boolean(),
  createdAt: z.date(),
  updatedAt: z.date()
});

const TokenAuthMethodConfigSchema = z.object({});

const IdentityAuthMethodConfigSchema = z.object({
  identityId: z.string(),
  identityName: z.string().nullable()
});

// Response shape of every "auth method" route of a gateway, relay or KMIP server.
export const AuthMethodViewSchema = z.discriminatedUnion("method", [
  z.object({ method: z.literal(ResourceAuthMethodType.Aws), config: AwsAuthMethodConfigSchema }),
  z.object({ method: z.literal(ResourceAuthMethodType.Gcp), config: GcpAuthMethodConfigSchema }),
  z.object({ method: z.literal(ResourceAuthMethodType.Kubernetes), config: KubernetesAuthMethodConfigSchema }),
  z.object({ method: z.literal(ResourceAuthMethodType.Token), config: TokenAuthMethodConfigSchema }),
  z.object({ method: z.literal(ResourceAuthMethodType.Identity), config: IdentityAuthMethodConfigSchema })
]);

const csvOf = (pattern: RE2, field: string, max: number, allowed: string) =>
  z
    .string()
    .trim()
    .max(max)
    .refine(
      (value) =>
        value
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
          .every((entry) => pattern.test(entry)),
      { message: `${field} must be a comma-separated list of ${allowed}` }
    );

// Every Google SA domain: the Compute Engine default lives on developer.gserviceaccount.com.
const serviceAccountEntry = new RE2("^[a-z0-9][a-z0-9-]{0,99}@[a-z0-9][a-z0-9.-]{0,99}\\.gserviceaccount\\.com$");
const projectEntry = new RE2("^[a-z][a-z0-9-]{4,28}[a-z0-9]$");
const zoneEntry = new RE2("^[a-z]([a-z0-9-]{0,62}[a-z0-9])?$");

export const validateAllowedServiceAccounts = csvOf(
  serviceAccountEntry,
  "Allowed service accounts",
  1024,
  "GCP service account emails, for example my-sa@my-project.iam.gserviceaccount.com"
).default("");

export const validateAllowedProjects = csvOf(projectEntry, "Allowed projects", 1024, "GCP project IDs").default("");

export const validateAllowedZones = csvOf(
  zoneEntry,
  "Allowed zones",
  1024,
  "GCP zone names, for example us-central1-a"
).default("");

// Namespaces are RFC 1123 labels; service account names are RFC 1123 subdomains, which also permit dots. Bounding the
// character set keeps an entry from matching more than it looks like it does once it reaches picomatch.
const namespaceEntry = new RE2("^[a-z0-9*]([a-z0-9*-]{0,61}[a-z0-9*])?$");
const nameEntry = new RE2("^[a-z0-9*]([a-z0-9*.-]{0,251}[a-z0-9*])?$");

export const validateAllowedNamespaces = csvOf(
  namespaceEntry,
  "Allowed namespaces",
  1024,
  'lowercase Kubernetes namespace names, optionally containing "*" wildcards'
);

export const validateAllowedNames = csvOf(
  nameEntry,
  "Allowed service account names",
  1024,
  'lowercase Kubernetes service account names, optionally containing "*" wildcards'
);

// Normalizes the host to a canonical `https://host[:port]` and rejects anything that is not a bare API server address.
// The scheme is matched case-insensitively, so "HTTPS://x" is not mangled into "https://HTTPS://x" and "HTTP://x"
// cannot slip past the https-only check.
export const validateKubernetesHost = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .transform((raw, ctx) => {
    const reject = (message: string) => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
      return z.NEVER;
    };

    const lowered = raw.toLowerCase();
    if (lowered.includes("://") && !lowered.startsWith("https://")) {
      return reject("Kubernetes host must use https");
    }
    const hasScheme = lowered.startsWith("https://");

    let url: URL;
    try {
      url = new URL(hasScheme ? raw : `https://${raw}`);
    } catch {
      return reject("Kubernetes host must be a valid URL, for example https://my-cluster.example.com:6443");
    }

    if (url.protocol.toLowerCase() !== "https:") {
      return reject("Kubernetes host must use https");
    }
    if (url.username || url.password) {
      return reject("Kubernetes host must not include credentials");
    }
    if (url.pathname !== "/" || url.search || url.hash) {
      return reject(
        "Kubernetes host must be the API server address only, with no path, for example https://my-cluster.example.com:6443"
      );
    }

    return `https://${url.host}`;
  });
