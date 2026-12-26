import RE2 from "re2";
import { z } from "zod";

import { AWSRegion } from "@app/domains/platform/app-connections/ce/module";

import { DEFAULT_TLS_PORTS, listItems } from "./pki-discovery-fns";
import { WindowsCertificateStore } from "./pki-discovery-types";

const LINUX_SERVER_DEFAULT_MAX_FOLDER_DEPTH = 8;
const LINUX_SERVER_MAX_FOLDER_DEPTH = 20;
const LINUX_SERVER_DEFAULT_MAX_FILE_SIZE_KB = 512;
const LINUX_SERVER_MAX_FILE_SIZE_KB = 10240;
const LINUX_SERVER_MAX_CONNECTIONS = 100;
const LINUX_SERVER_MAX_SEARCH_FOLDERS = 20;
const LINUX_SERVER_MAX_SKIP_FOLDERS = 50;
const WINDOWS_SERVER_MAX_CONNECTIONS = 100;
const KUBERNETES_MAX_CONNECTIONS = 100;
const KUBERNETES_MAX_NAMESPACES = 100;
const KUBERNETES_MAX_NAMESPACE_LENGTH = 63;
export const AWS_ACM_MAX_CONNECTIONS = 100;

export const DEFAULT_WINDOWS_CERTIFICATE_STORES = [
  WindowsCertificateStore.Personal,
  WindowsCertificateStore.WebHosting
];

const KUBERNETES_NAMESPACE = new RE2("^[a-z0-9]([-a-z0-9]*[a-z0-9])?$");
const FORBIDDEN_PATH_CHARACTERS = new RE2("[\\x00\\r\\n]");
const PARENT_SEGMENT = new RE2("(^|/)\\.\\.(/|$)");

const LinuxFolderPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((value) => value.startsWith("/"), "Folder paths must be absolute, for example /etc/ssl")
  .refine((value) => !FORBIDDEN_PATH_CHARACTERS.test(value), "Folder paths cannot contain line breaks")
  .refine((value) => !PARENT_SEGMENT.test(value), "Folder paths cannot contain '..'");

export const NetworkTargetConfigSchema = z
  .object({
    ipRanges: z.array(z.string().max(64)).optional().describe("IP addresses or CIDR ranges to scan (Network jobs)."),
    domains: z.array(z.string().max(253)).optional().describe("Domains to scan (Network jobs)."),
    ports: z.string().max(256).default(DEFAULT_TLS_PORTS).describe("Comma-separated ports or ranges (Network jobs).")
  })
  .strict();

export const LinuxServerTargetConfigSchema = z
  .object({
    connectionIds: z
      .array(z.string().uuid().toLowerCase())
      .min(1, "Select at least one SSH connection")
      .max(LINUX_SERVER_MAX_CONNECTIONS, `Select at most ${LINUX_SERVER_MAX_CONNECTIONS} SSH connections`)
      .refine((ids) => new Set(ids).size === ids.length, "Each SSH connection can be listed once")
      .describe("IDs of the SSH connections to scan. Each connection must use a gateway."),
    searchFolderPaths: z
      .array(LinuxFolderPathSchema)
      .min(1, "Add at least one folder to search")
      .max(LINUX_SERVER_MAX_SEARCH_FOLDERS)
      .describe("Folders to search. Each folder is searched along with the folders below it."),
    skipFolderPaths: z
      .array(LinuxFolderPathSchema)
      .max(LINUX_SERVER_MAX_SKIP_FOLDERS)
      .default([])
      .describe("Folders that are never entered."),
    maxFolderDepth: z
      .number()
      .int()
      .min(1)
      .max(LINUX_SERVER_MAX_FOLDER_DEPTH)
      .default(LINUX_SERVER_DEFAULT_MAX_FOLDER_DEPTH)
      .describe("How many levels below each search folder to go."),
    maxFileSizeKb: z
      .number()
      .int()
      .min(1)
      .max(LINUX_SERVER_MAX_FILE_SIZE_KB)
      .default(LINUX_SERVER_DEFAULT_MAX_FILE_SIZE_KB)
      .describe("Files bigger than this, in KB, are skipped."),
    importStandaloneCaCertificates: z
      .boolean()
      .default(false)
      .describe("Also import CA certificates found on their own. Leaf certificates always bring their chain.")
  })
  .strict();

export const WindowsServerTargetConfigSchema = z
  .object({
    connectionIds: z
      .array(z.string().uuid().toLowerCase())
      .min(1, "Select at least one Windows (WinRM) connection")
      .max(
        WINDOWS_SERVER_MAX_CONNECTIONS,
        `Select at most ${WINDOWS_SERVER_MAX_CONNECTIONS} Windows (WinRM) connections`
      )
      .refine((ids) => new Set(ids).size === ids.length, "Each Windows (WinRM) connection can be listed once")
      .describe("IDs of the Windows (WinRM) connections to scan. Each connection must use a gateway."),
    certificateStores: z
      .array(z.nativeEnum(WindowsCertificateStore))
      .min(1, "Select at least one certificate store")
      .refine((stores) => new Set(stores).size === stores.length, "Each certificate store can be listed once")
      .default(DEFAULT_WINDOWS_CERTIFICATE_STORES)
      .describe(
        "LocalMachine certificate stores to read. CA and Root can be selected only when importStandaloneCaCertificates is true."
      ),
    importStandaloneCaCertificates: z
      .boolean()
      .default(false)
      .describe("Also import CA certificates found on their own. Leaf certificates always bring their chain.")
  })
  .strict();

export const KubernetesTargetConfigSchema = z
  .object({
    connectionIds: z
      .array(z.string().uuid().toLowerCase())
      .min(1, "Select at least one Kubernetes connection")
      .max(KUBERNETES_MAX_CONNECTIONS, `Select at most ${KUBERNETES_MAX_CONNECTIONS} Kubernetes connections`)
      .refine((ids) => new Set(ids).size === ids.length, "Each Kubernetes connection can be listed once")
      .describe("IDs of the Kubernetes connections to scan, one per cluster. Each connection must use a gateway."),
    namespaces: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(KUBERNETES_MAX_NAMESPACE_LENGTH)
          .refine(
            (value) => KUBERNETES_NAMESPACE.test(value),
            "Namespace names use lowercase letters, numbers and hyphens, for example ingress-nginx"
          )
      )
      .max(KUBERNETES_MAX_NAMESPACES)
      .refine((namespaces) => new Set(namespaces).size === namespaces.length, "Each namespace can be listed once")
      .default([])
      .describe("Namespaces to scan. Leave empty to scan every namespace in each cluster.")
  })
  .strict();

const AWS_REGIONS: string[] = Object.values(AWSRegion);
const MAX_LISTED_REGIONS = 5;

// At most one issue however many regions are wrong, so a refusal reads as one sentence.
const refineAwsRegions = (regions: AWSRegion[], ctx: z.RefinementCtx) => {
  if (regions.length > AWS_REGIONS.length) return;
  const unknown = [...new Set(regions.map(String))].filter((region) => !AWS_REGIONS.includes(region));
  if (unknown.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Infisical can't scan these regions: ${listItems(unknown, MAX_LISTED_REGIONS)}`
    });
  } else if (new Set(regions).size !== regions.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Each region can be listed once" });
  }
};

export const AwsAcmTargetConfigSchema = z
  .object({
    connectionIds: z
      .array(z.string().uuid().toLowerCase())
      .min(1, "Select at least one AWS connection")
      .max(AWS_ACM_MAX_CONNECTIONS, `Select at most ${AWS_ACM_MAX_CONNECTIONS} AWS connections`)
      .refine((ids) => new Set(ids).size === ids.length, "Each AWS connection can be listed once")
      .describe("IDs of the AWS connections to scan. Every connection is scanned in every region."),
    regions: z
      .array(z.custom<AWSRegion>())
      .min(1, "Select at least one region")
      .max(AWS_REGIONS.length, `Select at most ${AWS_REGIONS.length} regions`)
      .superRefine(refineAwsRegions)
      .describe("AWS regions to scan with every connection.")
  })
  .strict();

export const CA_ONLY_WINDOWS_STORES: readonly WindowsCertificateStore[] = [
  WindowsCertificateStore.IntermediateCertificationAuthorities,
  WindowsCertificateStore.TrustedRootCertificationAuthorities
];

export const selectsCaStoresWithoutImport = (config: {
  certificateStores: WindowsCertificateStore[];
  importStandaloneCaCertificates: boolean;
}) =>
  !config.importStandaloneCaCertificates &&
  config.certificateStores.some((store) => CA_ONLY_WINDOWS_STORES.includes(store));

// The type-specific schema re-validates on the service; this only keeps the router's shared fields neutral. A refusal here
// is a 422 whose message is an array of issues, so the rules people run into (how many connections, which regions) are
// left to the service, which answers with one sentence. The ceiling here only stops a list nobody would send by mistake.
const MAX_INPUT_TARGETS = 1000;

export const DiscoveryTargetConfigInputSchema = NetworkTargetConfigSchema.partial()
  .merge(LinuxServerTargetConfigSchema.partial())
  .merge(WindowsServerTargetConfigSchema.partial())
  .merge(KubernetesTargetConfigSchema.partial())
  .merge(AwsAcmTargetConfigSchema.partial())
  .extend({
    // Merged into the generated OpenAPI schema, which keeps the list of regions in the API reference.
    regions: z
      .array(z.string().max(64))
      .max(MAX_INPUT_TARGETS)
      .optional()
      .describe(
        JSON.stringify({
          description: "AWS regions to scan with every connection.",
          items: { type: "string", enum: AWS_REGIONS }
        })
      ),
    connectionIds: z
      .array(z.string().uuid().toLowerCase())
      .min(1, "Select at least one connection")
      .max(MAX_INPUT_TARGETS)
      .optional()
      .describe(
        "SSH connections for Linux Server jobs or Windows (WinRM) connections for Windows Server jobs, one per server. Kubernetes connections for Kubernetes jobs, one per cluster. AWS connections for AWS Certificate Manager jobs."
      )
  })
  .describe(
    "Target configuration. Network jobs use domains, ipRanges and ports. Linux Server jobs use connectionIds, searchFolderPaths, skipFolderPaths, maxFolderDepth, maxFileSizeKb and importStandaloneCaCertificates. Windows Server jobs use connectionIds, certificateStores and importStandaloneCaCertificates. Kubernetes jobs use connectionIds and namespaces. AWS Certificate Manager jobs use connectionIds and regions."
  );

export const formatTargetConfigIssue = ({ path, message }: z.ZodIssue) =>
  path.length > 0 ? `targetConfig.${path.join(".")}: ${message}` : `targetConfig: ${message}`;
