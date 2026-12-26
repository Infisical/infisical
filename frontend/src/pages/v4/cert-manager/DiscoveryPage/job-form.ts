import { isAxiosError } from "axios";
import { z } from "zod";

import {
  DEFAULT_LINUX_SEARCH_FOLDERS,
  DEFAULT_MAX_FILE_SIZE_KB,
  DEFAULT_MAX_FOLDER_DEPTH,
  DEFAULT_WINDOWS_CERTIFICATE_STORES,
  MAX_FILE_SIZE_KB,
  MAX_FOLDER_DEPTH,
  MAX_KUBERNETES_NAMESPACES
} from "@app/helpers/pkiDiscovery";
import type { GatewayCapability, TGatewayV2 } from "@app/hooks/api/gateways-v2/types";
import {
  PkiDiscoveryType,
  type TAwsAcmTargetConfig,
  type TPkiDiscovery,
  type TPkiDiscoveryTargetConfig,
  WindowsCertificateStore
} from "@app/hooks/api/pkiDiscovery/types";
import { slugSchema } from "@app/lib/schemas/slugSchema";

export const MAX_PORTS = 5;
export const MAX_IPS = 256;
export const MAX_DOMAINS = 20;
export const MIN_CIDR_PREFIX = 24;
export const DEFAULT_TLS_PORTS = "443,8443,636,993,995";
const MAX_HOST_CONNECTIONS = 100;
export const MAX_SEARCH_FOLDERS = 20;
export const MAX_SKIP_FOLDERS = 50;

type SelectedConnection = { id: string; name: string };

// The editor may use only the connections listed for them, so a selected connection missing from that list is one
// they can't use. The server refuses an edit that widens the scan unless the editor can use every connection on it.
export const unusableConnections = (selected: SelectedConnection[], available: { id: string }[]) =>
  selected.filter((connection) => !available.some(({ id }) => id === connection.id));

type HostConnection = { gatewayId?: string | null; gatewayPoolId?: string | null };
type GatewayList = Pick<TGatewayV2, "id" | "capabilities">[] | undefined;

/**
 * Why a connection can't run this job's scans, or undefined when nothing shows it can't. Listing gateways needs an
 * organization permission that using a connection doesn't, so a list that hasn't loaded never blocks one.
 */
export const hostConnectionUnusableReason = (
  connection: HostConnection,
  { capability, gateways }: { capability?: GatewayCapability; gateways: GatewayList }
) => {
  if (!capability) return undefined;
  if (!connection.gatewayId && !connection.gatewayPoolId) return "No gateway";
  const gateway = gateways?.find(({ id }) => id === connection.gatewayId);
  return gateway && gateway.capabilities?.[capability] !== true ? "Update gateway" : undefined;
};

export const gatewayNote = (
  connections: (SelectedConnection & HostConnection)[],
  {
    capability,
    gateways,
    selectedIds
  }: {
    capability?: GatewayCapability;
    gateways: { data: GatewayList; error: unknown };
    selectedIds: string[];
  }
) => {
  if (!capability) return undefined;
  if (gateways.data) {
    const outdated = connections.filter(
      (connection) =>
        selectedIds.includes(connection.id) &&
        hostConnectionUnusableReason(connection, { capability, gateways: gateways.data }) ===
          "Update gateway"
    );
    return outdated.length
      ? `Update the gateway on ${outdated.map(({ name }) => name).join(", ")} to the latest version. It's too old for certificate scanning, so the scan will fail there.`
      : undefined;
  }
  if (!gateways.error || !connections.some(({ gatewayId }) => gatewayId)) return undefined;
  return isAxiosError(gateways.error) && gateways.error.response?.status === 403
    ? "You don't have permission to view gateways, so their versions couldn't be checked. A scan can fail if a connection's gateway is too old."
    : "Couldn't check your gateways, so a scan can fail if a connection's gateway is too old. Try again later to check them.";
};

export const widenHint = (unusable: SelectedConnection[], change: string, remaining: string) =>
  unusable.length
    ? `${change} needs permission to use every connection on this job, and you can't use ${unusable
        .map((connection) => connection.name)
        .join(", ")}. You can still ${remaining}.`
    : undefined;

export const SCAN_INTERVAL_OPTIONS = [
  { value: "1", label: "Daily" },
  { value: "7", label: "Weekly" },
  { value: "14", label: "Every 2 weeks" },
  { value: "30", label: "Monthly" }
];

export const CA_CERTIFICATE_STORES = [
  WindowsCertificateStore.IntermediateCertificationAuthorities,
  WindowsCertificateStore.TrustedRootCertificationAuthorities
];

const validatePorts = (portsStr: string): string | null => {
  if (!portsStr.trim()) return "Ports are required";
  const ranges = portsStr.split(",").map((rawPart) => {
    const part = rawPart.trim();
    const [start, end = start] = part.split("-").map((p) => parseInt(p.trim(), 10));
    return { part, start, end };
  });
  const invalid = ranges.find(
    ({ start, end }) =>
      Number.isNaN(start) || Number.isNaN(end) || start < 1 || end > 65535 || start > end
  );
  if (invalid)
    return invalid.part.includes("-")
      ? `Invalid port range: ${invalid.part}`
      : `Invalid port: ${invalid.part}`;
  const portCount = ranges.reduce((count, { start, end }) => count + end - start + 1, 0);
  if (portCount > MAX_PORTS) return `Maximum ${MAX_PORTS} ports allowed (you have ${portCount})`;
  return null;
};

const splitTargets = (targetsStr: string) =>
  targetsStr
    .split(/[\n,]/)
    .map((t) => t.trim())
    .filter(Boolean);

const validateTargets = (targetsStr: string): string | null => {
  const targets = splitTargets(targetsStr);
  if (targets.length === 0) return "At least one target is required";
  const cidrRanges = targets.filter((t) => t.includes("/"));
  const singleIps = targets.filter((t) => !t.includes("/") && /^\d/.test(t));
  const domains = targets.filter((t) => /[a-zA-Z]/.test(t) && !t.includes("/"));
  if (domains.some((d) => d.startsWith("*"))) return "Wildcard domains aren't supported";
  const invalidCidr = cidrRanges.find((cidr) => {
    const prefixMatch = cidr.match(/\/(\d+)$/);
    return prefixMatch ? parseInt(prefixMatch[1], 10) < MIN_CIDR_PREFIX : false;
  });
  if (invalidCidr)
    return `CIDR range too large: ${invalidCidr}. Maximum is /${MIN_CIDR_PREFIX} (256 IPs)`;
  const totalIpCount = cidrRanges.reduce((count, cidr) => {
    const prefixMatch = cidr.match(/\/(\d+)$/);
    return prefixMatch ? count + 2 ** (32 - parseInt(prefixMatch[1], 10)) : count;
  }, singleIps.length);
  if (totalIpCount > MAX_IPS)
    return `Maximum ${MAX_IPS} total IPs allowed (including expanded CIDR ranges)`;
  if (domains.length > MAX_DOMAINS) return `Maximum ${MAX_DOMAINS} domains allowed per discovery`;
  return null;
};

export const parseTargets = (targetsStr: string) => {
  const domains: string[] = [];
  const ipRanges: string[] = [];
  splitTargets(targetsStr).forEach((target) => {
    if (/[a-zA-Z]/.test(target) && !target.includes("/")) domains.push(target);
    else ipRanges.push(target);
  });
  return { domains, ipRanges };
};

export const validateLinuxFolder = (value: string) => {
  const isAbsolute =
    value.startsWith("/") && !/[\r\n]/.test(value) && !/(^|\/)\.\.(\/|$)/.test(value);
  if (!isAbsolute) return "Use an absolute folder path, for example /etc/ssl";
  if (value.length > 1024) return "Folder paths can be at most 1024 characters";
  return undefined;
};

const KUBERNETES_NAMESPACE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export const validateKubernetesNamespace = (value: string) => {
  if (value.length > 63) return "Namespace names can be at most 63 characters";
  if (!KUBERNETES_NAMESPACE.test(value))
    return "Namespace names use lowercase letters, numbers and hyphens, for example ingress-nginx";
  return undefined;
};

const boundedInt = (max: number, requiredMessage: string, rangeMessage: string) =>
  z
    .number({ required_error: requiredMessage, invalid_type_error: requiredMessage })
    .int(rangeMessage)
    .min(1, rangeMessage)
    .max(max, rangeMessage);

const BaseSchema = z.object({
  name: slugSchema({ field: "Name", max: 100 }),
  description: z.string().trim().max(255, "Description can be at most 255 characters").optional(),
  isAutoScanEnabled: z.boolean(),
  scanIntervalDays: z
    .number()
    .min(1, "Enter an interval between 1 and 365 days")
    .max(365, "Enter an interval between 1 and 365 days")
});

const issueSchema = (validate: (value: string) => string | null) =>
  z.string().superRefine((val, ctx) => {
    const error = validate(val);
    if (error) ctx.addIssue({ code: z.ZodIssueCode.custom, message: error });
  });

const NetworkSchema = BaseSchema.extend({
  discoveryType: z.literal(PkiDiscoveryType.Network),
  targets: issueSchema(validateTargets),
  ports: issueSchema(validatePorts),
  gatewayId: z.string().nullable().optional(),
  gatewayPoolId: z.string().nullable().optional()
});

const hostConnectionsSchema = (connectionLabel: string) =>
  z
    .array(z.object({ id: z.string(), name: z.string() }))
    .min(1, `Select at least one ${connectionLabel} connection`)
    .max(
      MAX_HOST_CONNECTIONS,
      `Select up to ${MAX_HOST_CONNECTIONS} ${connectionLabel} connections`
    );

const LinuxServerSchema = BaseSchema.extend({
  discoveryType: z.literal(PkiDiscoveryType.LinuxServer),
  connections: hostConnectionsSchema("SSH"),
  searchFolderPaths: z
    .array(z.string())
    .min(1, "Add at least one folder to search")
    .max(MAX_SEARCH_FOLDERS, `Add up to ${MAX_SEARCH_FOLDERS} search folders`),
  skipFolderPaths: z
    .array(z.string())
    .max(MAX_SKIP_FOLDERS, `Add up to ${MAX_SKIP_FOLDERS} skip folders`),
  maxFolderDepth: boundedInt(
    MAX_FOLDER_DEPTH,
    "Enter how many folder levels to search",
    `Enter a depth between 1 and ${MAX_FOLDER_DEPTH}`
  ),
  maxFileSizeKb: boundedInt(
    MAX_FILE_SIZE_KB,
    "Enter the largest file size to read, in KB",
    `Enter a size between 1 and ${MAX_FILE_SIZE_KB} KB`
  ),
  importStandaloneCaCertificates: z.boolean()
});

const WindowsServerSchema = BaseSchema.extend({
  discoveryType: z.literal(PkiDiscoveryType.WindowsServer),
  connections: hostConnectionsSchema("Windows (WinRM)"),
  certificateStores: z
    .array(z.nativeEnum(WindowsCertificateStore))
    .min(1, "Select at least one certificate store"),
  importStandaloneCaCertificates: z.boolean()
});

const KubernetesSchema = BaseSchema.extend({
  discoveryType: z.literal(PkiDiscoveryType.Kubernetes),
  connections: hostConnectionsSchema("Kubernetes"),
  namespaces: z
    .array(z.string())
    .max(MAX_KUBERNETES_NAMESPACES, `Add up to ${MAX_KUBERNETES_NAMESPACES} namespaces`),
  // Text left in the namespaces field that was not added. Continuing would drop it, and with no namespaces listed
  // the job would scan every namespace instead of the one the user typed.
  namespaceDraft: z
    .string()
    .refine((draft) => !draft.trim(), "Press Enter to add this namespace, or clear the field")
});

const AwsAcmSchema = BaseSchema.extend({
  discoveryType: z.literal(PkiDiscoveryType.AwsAcm),
  connections: hostConnectionsSchema("AWS"),
  regions: z.array(z.string()).min(1, "Select at least one region")
});

const JobSchema = z.discriminatedUnion("discoveryType", [
  NetworkSchema,
  LinuxServerSchema,
  WindowsServerSchema,
  KubernetesSchema,
  AwsAcmSchema
]);

type TJob = z.infer<typeof JobSchema>;

export type JobDraft = {
  discoveryType: PkiDiscoveryType;
  name: string;
  description: string;
  isAutoScanEnabled: boolean;
  scanIntervalDays: number;
  targets: string;
  ports: string;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  connections: { id: string; name: string }[];
  searchFolderPaths: string[];
  skipFolderPaths: string[];
  maxFolderDepth: number | null;
  maxFileSizeKb: number;
  certificateStores: WindowsCertificateStore[];
  importStandaloneCaCertificates: boolean;
  namespaces: string[];
  namespaceDraft: string;
  regions: string[];
};

export type JobErrors = Partial<Record<keyof JobDraft, string>>;

export const jobDraft = (type: PkiDiscoveryType, discovery?: TPkiDiscovery): JobDraft => {
  const config = discovery?.targetConfig;
  const importStandaloneCaCertificates = config?.importStandaloneCaCertificates ?? false;
  const stores = new Set(config?.certificateStores ?? DEFAULT_WINDOWS_CERTIFICATE_STORES);
  const caStores = new Set(CA_CERTIFICATE_STORES);
  return {
    discoveryType: type,
    name: discovery?.name ?? "",
    description: discovery?.description ?? "",
    isAutoScanEnabled: discovery?.isAutoScanEnabled ?? false,
    scanIntervalDays: discovery?.scanIntervalDays ?? 7,
    targets: [...(config?.domains ?? []), ...(config?.ipRanges ?? [])].join("\n"),
    ports: config?.ports ?? DEFAULT_TLS_PORTS,
    gatewayId: discovery?.gatewayId ?? null,
    gatewayPoolId: discovery?.gatewayPoolId ?? null,
    connections: discovery?.connections ?? [],
    searchFolderPaths: config?.searchFolderPaths ?? DEFAULT_LINUX_SEARCH_FOLDERS,
    skipFolderPaths: config?.skipFolderPaths ?? [],
    maxFolderDepth: config?.maxFolderDepth ?? DEFAULT_MAX_FOLDER_DEPTH,
    maxFileSizeKb: config?.maxFileSizeKb ?? DEFAULT_MAX_FILE_SIZE_KB,
    certificateStores: Object.values(WindowsCertificateStore).filter(
      (store) => stores.has(store) && (importStandaloneCaCertificates || !caStores.has(store))
    ),
    importStandaloneCaCertificates,
    namespaces: config?.namespaces ?? [],
    namespaceDraft: "",
    regions: config?.regions ?? []
  };
};

export const jobErrors = (draft: JobDraft, fields: readonly (keyof JobDraft)[]): JobErrors => {
  const result = JobSchema.safeParse(draft);
  if (result.success) return {};
  const errors: JobErrors = {};
  const wanted = new Set(fields);
  result.error.issues.forEach((issue) => {
    const key = issue.path[0] as keyof JobDraft;
    if (wanted.has(key) && !errors[key]) errors[key] = issue.message;
  });
  return errors;
};

const parsed = (draft: JobDraft) => JobSchema.parse(draft);

const targetConfigOf = (job: TJob): TPkiDiscoveryTargetConfig => {
  if (job.discoveryType === PkiDiscoveryType.AwsAcm)
    return {
      connectionIds: job.connections.map((c) => c.id),
      regions: job.regions
    } satisfies TAwsAcmTargetConfig;
  if (job.discoveryType === PkiDiscoveryType.Kubernetes)
    return {
      connectionIds: job.connections.map((c) => c.id),
      namespaces: job.namespaces
    };
  if (job.discoveryType === PkiDiscoveryType.WindowsServer)
    return {
      connectionIds: job.connections.map((c) => c.id),
      certificateStores: job.certificateStores,
      importStandaloneCaCertificates: job.importStandaloneCaCertificates
    };
  if (job.discoveryType === PkiDiscoveryType.LinuxServer)
    return {
      connectionIds: job.connections.map((c) => c.id),
      searchFolderPaths: job.searchFolderPaths,
      skipFolderPaths: job.skipFolderPaths,
      maxFolderDepth: job.maxFolderDepth,
      maxFileSizeKb: job.maxFileSizeKb,
      importStandaloneCaCertificates: job.importStandaloneCaCertificates
    };
  const { domains, ipRanges } = parseTargets(job.targets);
  return {
    domains: domains.length ? domains : undefined,
    ipRanges: ipRanges.length ? ipRanges : undefined,
    ports: job.ports.trim()
  };
};

export const createJobDto = (draft: JobDraft, projectId: string) => {
  const job = parsed(draft);
  const isNetwork = job.discoveryType === PkiDiscoveryType.Network;
  return {
    projectId,
    name: job.name,
    description: job.description || undefined,
    discoveryType: job.discoveryType,
    targetConfig: targetConfigOf(job),
    isAutoScanEnabled: job.isAutoScanEnabled,
    gatewayId: (isNetwork && job.gatewayId) || undefined,
    gatewayPoolId: (isNetwork && job.gatewayPoolId) || undefined,
    scanIntervalDays: job.isAutoScanEnabled ? job.scanIntervalDays : undefined
  };
};

export const updateJobDto = (draft: JobDraft, discoveryId: string) => {
  const job = parsed(draft);
  const isNetwork = job.discoveryType === PkiDiscoveryType.Network;
  return {
    discoveryId,
    name: job.name,
    description: job.description || null,
    targetConfig: targetConfigOf(job),
    isAutoScanEnabled: job.isAutoScanEnabled,
    ...(isNetwork && {
      gatewayId: job.gatewayId || null,
      gatewayPoolId: job.gatewayPoolId || null
    }),
    scanIntervalDays: job.isAutoScanEnabled ? job.scanIntervalDays : null
  };
};
