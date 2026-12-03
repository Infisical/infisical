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
import {
  PkiDiscoveryType,
  TPkiDiscovery,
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
  if (invalid) {
    return invalid.part.includes("-")
      ? `Invalid port range: ${invalid.part}`
      : `Invalid port: ${invalid.part}`;
  }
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

  if (domains.some((d) => d.startsWith("*"))) {
    return "Wildcard domains aren't supported";
  }

  const invalidCidr = cidrRanges.find((cidr) => {
    const prefixMatch = cidr.match(/\/(\d+)$/);
    return prefixMatch ? parseInt(prefixMatch[1], 10) < MIN_CIDR_PREFIX : false;
  });
  if (invalidCidr) {
    return `CIDR range too large: ${invalidCidr}. Maximum is /${MIN_CIDR_PREFIX} (256 IPs)`;
  }

  const totalIpCount = cidrRanges.reduce((count, cidr) => {
    const prefixMatch = cidr.match(/\/(\d+)$/);
    return prefixMatch ? count + 2 ** (32 - parseInt(prefixMatch[1], 10)) : count;
  }, singleIps.length);
  if (totalIpCount > MAX_IPS) {
    return `Maximum ${MAX_IPS} total IPs allowed (including expanded CIDR ranges)`;
  }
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

const isAbsoluteFolder = (value: string) =>
  value.startsWith("/") && !/[\r\n]/.test(value) && !/(^|\/)\.\.(\/|$)/.test(value);

export const validateLinuxFolder = (value: string) => {
  if (!isAbsoluteFolder(value)) return "Use an absolute folder path, for example /etc/ssl";
  if (value.length > 1024) return "Folder paths can be at most 1024 characters";
  return null;
};

const KUBERNETES_NAMESPACE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export const validateKubernetesNamespace = (value: string) => {
  if (value.length > 63) return "Namespace names can be at most 63 characters";
  if (!KUBERNETES_NAMESPACE.test(value)) {
    return "Namespace names use lowercase letters, numbers and hyphens, for example ingress-nginx";
  }
  return null;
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

const NetworkSchema = BaseSchema.extend({
  discoveryType: z.literal(PkiDiscoveryType.Network),
  targets: z.string().superRefine((val, ctx) => {
    const error = validateTargets(val);
    if (error) ctx.addIssue({ code: z.ZodIssueCode.custom, message: error });
  }),
  ports: z.string().superRefine((val, ctx) => {
    const error = validatePorts(val);
    if (error) ctx.addIssue({ code: z.ZodIssueCode.custom, message: error });
  }),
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
    .optional()
    .refine((draft) => !draft?.trim(), "Press Enter to add this namespace, or clear the field")
});

export const CA_CERTIFICATE_STORES = [
  WindowsCertificateStore.IntermediateCertificationAuthorities,
  WindowsCertificateStore.TrustedRootCertificationAuthorities
];

export const DiscoveryJobFormSchema = z.discriminatedUnion("discoveryType", [
  NetworkSchema,
  LinuxServerSchema,
  WindowsServerSchema,
  KubernetesSchema
]);

export type TDiscoveryJobForm = z.infer<typeof DiscoveryJobFormSchema>;
export type TNetworkDiscoveryJobForm = z.infer<typeof NetworkSchema>;
export type TLinuxServerDiscoveryJobForm = z.infer<typeof LinuxServerSchema>;
export type TWindowsServerDiscoveryJobForm = z.infer<typeof WindowsServerSchema>;
export type TKubernetesDiscoveryJobForm = z.infer<typeof KubernetesSchema>;
export type THostDiscoveryJobForm =
  | TLinuxServerDiscoveryJobForm
  | TWindowsServerDiscoveryJobForm
  | TKubernetesDiscoveryJobForm;

export const getDefaultFormValues = (
  type: PkiDiscoveryType,
  discovery?: TPkiDiscovery
): Partial<TDiscoveryJobForm> => {
  const base = {
    name: discovery?.name ?? "",
    description: discovery?.description ?? "",
    isAutoScanEnabled: discovery?.isAutoScanEnabled ?? false,
    scanIntervalDays: discovery?.scanIntervalDays ?? 7
  };

  if (type === PkiDiscoveryType.WindowsServer) {
    const config = discovery?.targetConfig;
    const importStandaloneCaCertificates = config?.importStandaloneCaCertificates ?? false;
    return {
      ...base,
      discoveryType: PkiDiscoveryType.WindowsServer,
      connections: discovery?.connections ?? [],
      certificateStores: Object.values(WindowsCertificateStore).filter(
        (store) =>
          (config?.certificateStores ?? DEFAULT_WINDOWS_CERTIFICATE_STORES).includes(store) &&
          (importStandaloneCaCertificates || !CA_CERTIFICATE_STORES.includes(store))
      ),
      importStandaloneCaCertificates
    };
  }

  if (type === PkiDiscoveryType.Kubernetes) {
    return {
      ...base,
      discoveryType: PkiDiscoveryType.Kubernetes,
      connections: discovery?.connections ?? [],
      namespaces: discovery?.targetConfig.namespaces ?? []
    };
  }

  if (type === PkiDiscoveryType.LinuxServer) {
    const config = discovery?.targetConfig;
    return {
      ...base,
      discoveryType: PkiDiscoveryType.LinuxServer,
      connections: discovery?.connections ?? [],
      searchFolderPaths: config?.searchFolderPaths ?? DEFAULT_LINUX_SEARCH_FOLDERS,
      skipFolderPaths: config?.skipFolderPaths ?? [],
      maxFolderDepth: config?.maxFolderDepth ?? DEFAULT_MAX_FOLDER_DEPTH,
      maxFileSizeKb: config?.maxFileSizeKb ?? DEFAULT_MAX_FILE_SIZE_KB,
      importStandaloneCaCertificates: config?.importStandaloneCaCertificates ?? false
    };
  }

  const targets = [
    ...(discovery?.targetConfig.domains ?? []),
    ...(discovery?.targetConfig.ipRanges ?? [])
  ].join("\n");
  return {
    ...base,
    discoveryType: PkiDiscoveryType.Network,
    targets,
    ports: discovery?.targetConfig.ports ?? DEFAULT_TLS_PORTS,
    gatewayId: discovery?.gatewayId ?? null,
    gatewayPoolId: discovery?.gatewayPoolId ?? null
  };
};
