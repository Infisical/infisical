import { useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { TilePicker } from "@infisical/cipher/patterns/tile-picker";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Checkbox } from "@infisical/cipher/ui/checkbox";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { Field, FieldError, FieldSet } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { MultiStep, type MultiStepStep } from "@infisical/cipher/ui/multi-step";
import { Select } from "@infisical/cipher/ui/select";
import { Switch } from "@infisical/cipher/ui/switch";
import { TagsInput } from "@infisical/cipher/ui/tags-input";
import { Textarea } from "@infisical/cipher/ui/textarea";

import {
  getDiscoveryDocsUrl,
  MAX_FOLDER_DEPTH,
  MAX_KUBERNETES_NAMESPACES,
  PKI_DISCOVERY_TYPE_MAP
} from "@app/helpers/pkiDiscovery";
import { isInfisicalCloud } from "@app/helpers/platform";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { GatewayCapability } from "@app/hooks/api/gateways-v2/types";
import {
  PkiDiscoveryType,
  type TPkiDiscovery,
  WindowsCertificateStore,
  WindowsCertificateStoreLabels
} from "@app/hooks/api/pkiDiscovery/types";

import { readableFailure } from "../../access/toast";
import { useConnectionCreateAction } from "../../components/connection-create-action";
import { providerMedia } from "../../components/provider-label";
import { awsRegionOptions } from "../../components/region-combobox";
import { useMultiStepClose } from "../../components/use-multi-step-close";
import { useV4Adapter } from "../../data/adapters";
import { GatewayPicker } from "../../networking/gateway-picker";
import { stepAside } from "../components/step-aside";
import { BadgeList, DiscoveryTypeIcon, DiscoveryTypeLabel } from "./discovery-shared";
import { useSaveEdit } from "./edit-conflict";
import {
  CA_CERTIFICATE_STORES,
  createJobDto,
  DEFAULT_TLS_PORTS,
  gatewayNote,
  hostConnectionUnusableReason,
  type JobDraft,
  type JobErrors,
  jobDraft,
  jobErrors,
  MAX_DOMAINS,
  MAX_IPS,
  MAX_PORTS,
  MAX_SEARCH_FOLDERS,
  MAX_SKIP_FOLDERS,
  MIN_CIDR_PREFIX,
  parseTargets,
  SCAN_INTERVAL_OPTIONS,
  unusableConnections,
  updateJobDto,
  validateKubernetesNamespace,
  validateLinuxFolder,
  widenHint
} from "./job-form";

type StepProps = {
  draft: JobDraft;
  errors: JobErrors;
  set: <K extends keyof JobDraft>(key: K, value: JobDraft[K]) => void;
};

const STORE_DESCRIPTIONS: Record<WindowsCertificateStore, string> = {
  [WindowsCertificateStore.Personal]:
    "Server certificates for IIS, Remote Desktop, SQL Server and most other applications.",
  [WindowsCertificateStore.WebHosting]: "Certificates added for IIS sites.",
  [WindowsCertificateStore.RemoteDesktop]: "The certificate Remote Desktop uses on this server.",
  [WindowsCertificateStore.IntermediateCertificationAuthorities]: "Intermediate CA certificates.",
  [WindowsCertificateStore.TrustedRootCertificationAuthorities]:
    "Root CAs this server trusts, including the public ones built into Windows."
};

const useUnusableConnections = (
  draft: JobDraft,
  app: AppConnection.Kubernetes | AppConnection.AWS,
  projectId: string
) => {
  const { connections, isPending, error } = useV4Adapter("pkiDiscovery").useHostConnections(
    [app],
    projectId
  );
  if (isPending || error) return [];
  return unusableConnections(draft.connections, connections);
};

// React Query clears the error while it retries a load that has no data, and this list polls, so the last error is kept
// until the list loads. Otherwise anything shown for the failure would flicker on every poll.
const useGatewayList = () => {
  const { data, error } = useV4Adapter("networking").useGateways();
  const [lastError, setLastError] = useState(error);
  if (error && error !== lastError) setLastError(error);
  return { data, error: data ? null : (error ?? lastError) };
};

const SERVER_STORES = [
  WindowsCertificateStore.Personal,
  WindowsCertificateStore.WebHosting,
  WindowsCertificateStore.RemoteDesktop
];

const TargetsStep = ({ draft, errors, set }: StepProps) => (
  <Stack gap={16}>
    <Field
      label="Targets"
      description={`Domains, IP addresses or CIDR ranges, one per line. Up to ${MAX_DOMAINS} domains or ${MAX_IPS} IPs, and CIDR ranges up to /${MIN_CIDR_PREFIX}.`}
      error={errors.targets}
      wide
    >
      <Textarea
        mono
        rows={5}
        value={draft.targets}
        placeholder={"example.com\napi.example.com\n192.168.1.0/24"}
        aria-invalid={Boolean(errors.targets) || undefined}
        onChange={(event) => set("targets", event.target.value)}
      />
    </Field>
    <Field
      label="Ports"
      description={`Up to ${MAX_PORTS} ports, comma separated. Ranges like 8000-8004 are allowed.`}
      error={errors.ports}
      wide
    >
      <Input
        mono
        value={draft.ports}
        placeholder={DEFAULT_TLS_PORTS}
        invalid={Boolean(errors.ports)}
        autoComplete="off"
        onChange={(event) => set("ports", event.target.value)}
      />
    </Field>
    <Field
      label="Gateway"
      optional
      description={`Use a gateway to reach targets on a private network.${
        isInfisicalCloud()
          ? ""
          : " Self-hosted instances can also set ALLOW_INTERNAL_IP_CONNECTIONS=true to scan private networks without one."
      }`}
      wide
    >
      <GatewayPicker
        label="Gateway"
        noGatewayLabel="No gateway"
        value={{ gatewayId: draft.gatewayId, gatewayPoolId: draft.gatewayPoolId }}
        onChange={(next) => {
          set("gatewayId", next.gatewayId);
          set("gatewayPoolId", next.gatewayPoolId);
        }}
      />
    </Field>
  </Stack>
);

const HostsStep = ({
  draft,
  errors,
  set,
  projectId,
  app,
  connectionLabel,
  unit = "server",
  capability
}: StepProps & {
  projectId: string;
  app: AppConnection.SSH | AppConnection.WinRM | AppConnection.Kubernetes | AppConnection.AWS;
  connectionLabel: string;
  unit?: "server" | "cluster" | "account";
  /** The gateway capability the scan needs. Omitted for types that run on Infisical and need no gateway. */
  capability?: GatewayCapability;
}) => {
  const {
    connections,
    isPending,
    error: loadError
  } = useV4Adapter("pkiDiscovery").useHostConnections([app], projectId);
  const gateways = useGatewayList();
  const unusableReason = (connection: {
    gatewayId?: string | null;
    gatewayPoolId?: string | null;
  }) => hostConnectionUnusableReason(connection, { capability, gateways: gateways.data });
  const listed = [
    ...connections.filter((connection) => !unusableReason(connection)),
    ...connections.filter((connection) => unusableReason(connection))
  ];
  const missingSelected = unusableConnections(draft.connections, connections);
  const [createdError, setCreatedError] = useState<string>();
  const create = useConnectionCreateAction(projectId, {
    app,
    onCreated: (connection) => {
      const reason = unusableReason(connection);
      if (reason === "No gateway") {
        setCreatedError(
          `${connection.name} has no gateway. Add one to the connection to scan this ${unit}.`
        );
        return;
      }
      if (reason === "Update gateway") {
        setCreatedError(
          `The gateway on ${connection.name} is too old for certificate scanning. Update it to the latest version.`
        );
        return;
      }
      setCreatedError(undefined);
      if (draft.connections.some((selected) => selected.id === connection.id)) return;
      set("connections", [...draft.connections, { id: connection.id, name: connection.name }]);
    }
  });
  const media = providerMedia("app-connection", app);
  const selectedIds = draft.connections.map((connection) => connection.id);
  const options = [
    ...listed.map((connection) => ({
      value: connection.id,
      label: connection.name,
      media,
      description: unusableReason(connection),
      // The picker locks a disabled option that's selected, so a selected one stays enabled and can be removed.
      disabled: Boolean(unusableReason(connection)) && !selectedIds.includes(connection.id)
    })),
    ...missingSelected.map((connection) => ({
      value: connection.id,
      label: connection.name,
      media,
      description: isPending || loadError ? undefined : "You can't use this connection"
    }))
  ];
  const names = new Map(options.map((option) => [option.value, option.label]));
  const fieldError =
    createdError ??
    (loadError
      ? `Couldn't load your ${connectionLabel} connections. Try again later.`
      : undefined) ??
    errors.connections;
  let description = `One connection per ${unit}. Only connections that use a gateway can be selected.`;
  if (!capability)
    description =
      draft.connections.length >= 2
        ? `Connections that reach the same ${unit} share one read of each region. Each connection needs ACM read access in every selected region.`
        : `Add a connection for each ${unit} to scan. Connections that reach the same ${unit} share one read of each region.`;
  if (!isPending && !loadError && !connections.length && !create.footer)
    description = `You don't have access to any ${connectionLabel} connections. Ask an admin to create one.`;
  return (
    <>
      <Field
        label={`${connectionLabel} connections`}
        description={[description, gatewayNote(connections, { capability, gateways, selectedIds })]
          .filter(Boolean)
          .join(" ")}
        error={fieldError}
        wide
      >
        {isPending && draft.connections.length > 0 ? (
          <BadgeList
            items={draft.connections.map((connection) => connection.name)}
            max={draft.connections.length}
            wrap
          />
        ) : (
          <Combobox
            multiple
            label={`${connectionLabel} connections`}
            placeholder="Select connections"
            emptyText={
              loadError
                ? `Couldn't load ${connectionLabel} connections`
                : `No ${connectionLabel} connections`
            }
            disabled={isPending}
            invalid={Boolean(fieldError)}
            options={options}
            footer={create.footer}
            value={selectedIds}
            onValueChange={(ids) => {
              setCreatedError(undefined);
              set(
                "connections",
                ids.map((id) => ({ id, name: names.get(id) ?? id }))
              );
            }}
          />
        )}
      </Field>
      {create.sheet}
    </>
  );
};

const RegionsStep = ({ draft, errors, set, projectId }: StepProps & { projectId: string }) => {
  const unusable = useUnusableConnections(draft, AppConnection.AWS, projectId);
  const known = new Set(awsRegionOptions.map((option) => option.value));
  const options = [
    ...awsRegionOptions,
    ...draft.regions
      .filter((region) => !known.has(region))
      .map((region) => ({ value: region, label: region, meta: region }))
  ];
  return (
    <Field
      label="Regions"
      description={
        [
          draft.regions.includes("us-east-1")
            ? undefined
            : "CloudFront distributions use certificates in US East (N. Virginia), us-east-1. Include it to find them.",
          widenHint(unusable, "Adding a region", "remove regions")
        ]
          .filter(Boolean)
          .join(" ") || undefined
      }
      error={errors.regions}
      wide
    >
      <Combobox
        multiple
        label="Regions"
        placeholder="Select regions"
        emptyText="No regions"
        invalid={Boolean(errors.regions)}
        options={options}
        value={draft.regions}
        onValueChange={(next) => set("regions", next)}
      />
    </Field>
  );
};

const FolderListField = ({
  label,
  description,
  value,
  error,
  maxFolders,
  onChange
}: {
  label: string;
  description: string;
  value: string[];
  error?: string;
  maxFolders: number;
  onChange: (value: string[]) => void;
}) => {
  const [tagError, setTagError] = useState<string>();
  const message = tagError ?? error;
  return (
    <Field label={label} description={description} error={message} wide>
      <TagsInput
        mono
        label={label}
        value={value}
        placeholder="Add a folder and press Enter"
        invalid={Boolean(message)}
        validate={(tag, existing) => {
          if (existing.includes(tag)) return "This folder is already in the list";
          if (existing.length >= maxFolders)
            return `Add up to ${maxFolders} ${label.toLowerCase()}`;
          return validateLinuxFolder(tag);
        }}
        onValidationChange={setTagError}
        onValueChange={onChange}
      />
    </Field>
  );
};

const FoldersStep = ({ draft, errors, set }: StepProps) => (
  <Stack gap={16}>
    <FolderListField
      label="Search folders"
      description="Absolute paths searched on every server. Subfolders are included."
      value={draft.searchFolderPaths}
      error={errors.searchFolderPaths}
      maxFolders={MAX_SEARCH_FOLDERS}
      onChange={(next) => set("searchFolderPaths", next)}
    />
    <FolderListField
      label="Skip folders"
      description="Folders left out of the search. /proc, /sys and /dev are always skipped."
      value={draft.skipFolderPaths}
      error={errors.skipFolderPaths}
      maxFolders={MAX_SKIP_FOLDERS}
      onChange={(next) => set("skipFolderPaths", next)}
    />
  </Stack>
);

const OptionsStep = ({ draft, errors, set }: StepProps) => (
  <Stack gap={16}>
    <Field
      label="Folder depth"
      description="How many subfolders deep to search. 1 checks only the files directly inside each search folder."
      error={errors.maxFolderDepth}
      wide
    >
      <Input
        type="number"
        min={1}
        max={MAX_FOLDER_DEPTH}
        value={draft.maxFolderDepth ?? ""}
        invalid={Boolean(errors.maxFolderDepth)}
        onChange={(event) =>
          set("maxFolderDepth", event.target.value === "" ? null : Number(event.target.value))
        }
      />
    </Field>
    <Switch
      layout="row"
      label="Include trust stores and CA bundles"
      description="A leaf certificate always comes in with its chain. Turn this on to also import CA certificates from files that hold no leaf, such as trust bundles."
      checked={draft.importStandaloneCaCertificates}
      onCheckedChange={(checked) => set("importStandaloneCaCertificates", checked)}
    />
  </Stack>
);

const StoreOptions = ({
  stores,
  value,
  disabled,
  onChange
}: {
  stores: WindowsCertificateStore[];
  value: WindowsCertificateStore[];
  disabled?: boolean;
  onChange: (stores: WindowsCertificateStore[]) => void;
}) => {
  const selected = new Set(value);
  return (
    <Stack gap={12}>
      {stores.map((store) => (
        <Checkbox
          key={store}
          label={WindowsCertificateStoreLabels[store]}
          description={STORE_DESCRIPTIONS[store]}
          disabled={disabled}
          checked={selected.has(store)}
          onCheckedChange={(checked) =>
            onChange(
              Object.values(WindowsCertificateStore).filter((entry) =>
                entry === store ? checked === true : selected.has(entry)
              )
            )
          }
        />
      ))}
    </Stack>
  );
};

const StoresStep = ({ draft, errors, set }: StepProps) => (
  <Stack gap={24}>
    <FieldSet legend="Server certificate stores">
      <StoreOptions
        stores={SERVER_STORES}
        value={draft.certificateStores}
        onChange={(next) => set("certificateStores", next)}
      />
    </FieldSet>
    <FieldSet legend="CA certificate stores">
      <Stack gap={16}>
        <Switch
          layout="row"
          label="Include CA certificates"
          description="Import the CA certificates in the selected stores. A leaf certificate always comes in with its chain."
          checked={draft.importStandaloneCaCertificates}
          onCheckedChange={(checked) => {
            set("importStandaloneCaCertificates", checked);
            if (!checked)
              set(
                "certificateStores",
                draft.certificateStores.filter((store) => !CA_CERTIFICATE_STORES.includes(store))
              );
          }}
        />
        <StoreOptions
          stores={CA_CERTIFICATE_STORES}
          value={draft.certificateStores}
          disabled={!draft.importStandaloneCaCertificates}
          onChange={(next) => set("certificateStores", next)}
        />
      </Stack>
    </FieldSet>
    {errors.certificateStores && <FieldError>{errors.certificateStores}</FieldError>}
  </Stack>
);

const NamespacesStep = ({
  draft,
  errors,
  set,
  projectId,
  savedNamespaces
}: StepProps & { projectId: string; savedNamespaces: string[] }) => {
  const [tagError, setTagError] = useState<string>();
  const unusable = useUnusableConnections(draft, AppConnection.Kubernetes, projectId);
  const message = tagError ?? errors.namespaceDraft ?? errors.namespaces;
  // A job that already scans every namespace can't widen, so the hint only applies to a saved list.
  const hint = savedNamespaces.length
    ? widenHint(
        unusable,
        "Adding a namespace, or clearing the list to scan every namespace,",
        "remove namespaces"
      )
    : undefined;
  return (
    <Field
      label="Namespaces"
      optional
      description={[
        draft.namespaces.length
          ? "Only these namespaces are scanned in each cluster."
          : "Every namespace in each cluster is scanned. Add namespaces to scan only those.",
        hint
      ]
        .filter(Boolean)
        .join(" ")}
      error={message}
      wide
    >
      <TagsInput
        mono
        label="Namespaces"
        value={draft.namespaces}
        draft={draft.namespaceDraft}
        placeholder="All namespaces"
        invalid={Boolean(message)}
        validate={(tag, existing) => {
          if (existing.includes(tag)) return "This namespace is already in the list";
          if (existing.length >= MAX_KUBERNETES_NAMESPACES)
            return `Add up to ${MAX_KUBERNETES_NAMESPACES} namespaces`;
          return validateKubernetesNamespace(tag);
        }}
        onValidationChange={setTagError}
        onDraftChange={(next) => {
          set("namespaceDraft", next);
          if (!next.trim()) setTagError(undefined);
        }}
        onValueChange={(next) => set("namespaces", next)}
      />
    </Field>
  );
};

const DetailsStep = ({ draft, errors, set }: StepProps) => (
  <Stack gap={16}>
    <Field
      label="Name"
      description="Lowercase letters, numbers and hyphens."
      error={errors.name}
      wide
    >
      <Input
        mono
        value={draft.name}
        placeholder="my-discovery-job"
        invalid={Boolean(errors.name)}
        autoComplete="off"
        onChange={(event) => set("name", event.target.value)}
      />
    </Field>
    <Field label="Description" optional error={errors.description} wide>
      <Textarea
        rows={3}
        value={draft.description}
        placeholder="What this job looks for"
        aria-invalid={Boolean(errors.description) || undefined}
        onChange={(event) => set("description", event.target.value)}
      />
    </Field>
    <Switch
      layout="row"
      label="Scan on a schedule"
      description="Turn off to only scan when you start it."
      checked={draft.isAutoScanEnabled}
      onCheckedChange={(checked) => set("isAutoScanEnabled", checked)}
    />
    {draft.isAutoScanEnabled && (
      <Field label="Scan interval" error={errors.scanIntervalDays} wide>
        <Select
          label="Scan interval"
          value={String(draft.scanIntervalDays)}
          options={SCAN_INTERVAL_OPTIONS}
          onValueChange={(next) => set("scanIntervalDays", Number(next))}
        />
      </Field>
    )}
  </Stack>
);

export const ReviewStep = ({ draft }: { draft: JobDraft }) => {
  const networking = useV4Adapter("networking");
  const isNetwork = draft.discoveryType === PkiDiscoveryType.Network;
  const gateways = useGatewayList();
  const pools = networking.usePools({
    enabled: isNetwork && Boolean(draft.gatewayPoolId)
  });
  let gatewayLabel = "None";
  if (draft.gatewayPoolId)
    gatewayLabel =
      pools.data?.find((pool) => pool.id === draft.gatewayPoolId)?.name ??
      (pools.error ? "A gateway pool (couldn't load its name)" : "Gateway pool");
  else if (draft.gatewayId)
    gatewayLabel =
      gateways.data?.find((gateway) => gateway.id === draft.gatewayId)?.name ??
      (gateways.error ? "A gateway (couldn't load its name)" : "Gateway");
  const targets = parseTargets(draft.targets);
  const enabled = (value: boolean) => (value ? "Enabled" : "Disabled");
  const connectionNames = draft.connections.map((connection) => connection.name);
  const items: (readonly [string, React.ReactNode])[] = [
    ["Type", <DiscoveryTypeLabel key="type" type={draft.discoveryType} />],
    ["Name", <code key="name">{draft.name}</code>],
    ["Description", draft.description || "None"],
    [
      "Schedule",
      draft.isAutoScanEnabled
        ? (SCAN_INTERVAL_OPTIONS.find((option) => option.value === String(draft.scanIntervalDays))
            ?.label ?? `Every ${draft.scanIntervalDays} days`)
        : "Manual only"
    ]
  ];
  if (isNetwork)
    items.push(
      ["Domains", <BadgeList key="domains" items={targets.domains} max={4} mono />],
      ["IP ranges", <BadgeList key="ips" items={targets.ipRanges} max={4} mono />],
      ["Ports", <code key="ports">{draft.ports}</code>],
      ["Gateway", gatewayLabel]
    );
  if (draft.discoveryType === PkiDiscoveryType.LinuxServer)
    items.push(
      ["Connections", <BadgeList key="hosts" items={connectionNames} max={4} />],
      ["Search folders", <BadgeList key="search" items={draft.searchFolderPaths} max={4} mono />],
      ["Skip folders", <BadgeList key="skip" items={draft.skipFolderPaths} max={4} mono />],
      ["Folder depth", String(draft.maxFolderDepth)],
      ["Include trust stores and CA bundles", enabled(draft.importStandaloneCaCertificates)]
    );
  if (draft.discoveryType === PkiDiscoveryType.WindowsServer)
    items.push(
      ["Connections", <BadgeList key="hosts" items={connectionNames} max={4} />],
      [
        "Certificate stores",
        <BadgeList
          key="stores"
          items={draft.certificateStores.map((store) => WindowsCertificateStoreLabels[store])}
          max={3}
        />
      ],
      ["Include CA certificates", enabled(draft.importStandaloneCaCertificates)]
    );
  if (draft.discoveryType === PkiDiscoveryType.Kubernetes)
    items.push(
      ["Connections", <BadgeList key="clusters" items={connectionNames} max={4} />],
      [
        "Namespaces",
        draft.namespaces.length ? (
          <BadgeList key="namespaces" items={draft.namespaces} max={4} mono />
        ) : (
          "All namespaces"
        )
      ]
    );
  if (draft.discoveryType === PkiDiscoveryType.AwsAcm)
    items.push(
      ["Connections", <BadgeList key="accounts" items={connectionNames} max={4} />],
      ["Regions", <BadgeList key="regions" items={draft.regions} max={4} mono />]
    );
  return <DataList variant="props" density="compact" items={items} />;
};

const TYPE_STEP_FIELDS: Record<string, (keyof JobDraft)[]> = {
  targets: ["targets", "ports", "gatewayId", "gatewayPoolId"],
  hosts: ["connections"],
  folders: ["searchFolderPaths", "skipFolderPaths"],
  options: ["maxFolderDepth", "maxFileSizeKb", "importStandaloneCaCertificates"],
  stores: ["certificateStores", "importStandaloneCaCertificates"],
  clusters: ["connections"],
  namespaces: ["namespaces", "namespaceDraft"],
  accounts: ["connections"],
  regions: ["regions"],
  details: ["name", "description", "isAutoScanEnabled", "scanIntervalDays"]
};

const JobSheet = ({
  projectId,
  discovery,
  onClose
}: {
  projectId: string;
  discovery?: TPkiDiscovery;
  onClose: () => void;
}) => {
  const adapter = useV4Adapter("pkiDiscovery");
  const create = adapter.useCreateDiscovery();
  const update = adapter.useUpdateDiscovery();
  const isEdit = Boolean(discovery);
  const [type, setType] = useState<PkiDiscoveryType | undefined>(discovery?.discoveryType);
  const [initial, setInitial] = useState<JobDraft | undefined>(() =>
    discovery ? jobDraft(discovery.discoveryType, discovery) : undefined
  );
  const [draft, setDraft] = useState<JobDraft | undefined>(initial);
  const [errors, setErrors] = useState<JobErrors>({});
  const [step, setStep] = useState(0);
  const dirty =
    (!isEdit && step > 0) || (draft ? JSON.stringify(draft) !== JSON.stringify(initial) : false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: dirty,
    onDiscard: onClose
  });
  const latest = adapter.useDiscovery(discovery?.id ?? "");
  const saveEdit = useSaveEdit({
    job: discovery,
    reload: async () => {
      const result = await latest.refetch();
      return result.error ? undefined : result.data;
    },
    onReloaded: (job) => {
      const saved = jobDraft(job.discoveryType, job);
      setInitial(saved);
      setDraft(saved);
      setErrors({});
    },
    send: async (expectedEditVersion) => {
      if (!draft || !discovery) return;
      await update.mutateAsync({ ...updateJobDto(draft, discovery.id), expectedEditVersion });
    }
  });

  const set: StepProps["set"] = (key, value) => {
    setDraft((current) => (current ? { ...current, [key]: value } : current));
    setErrors((current) => ({ ...current, [key]: undefined }));
  };

  const check = (key: string) => () => {
    if (!draft) return false;
    const next = jobErrors(draft, TYPE_STEP_FIELDS[key]);
    setErrors(next);
    return !Object.values(next).some(Boolean);
  };

  const stepProps = draft ? { draft, errors, set } : undefined;
  const typeSteps = (): MultiStepStep[] => {
    if (!stepProps || !type) return [];
    if (type === PkiDiscoveryType.LinuxServer)
      return [
        {
          title: "Hosts",
          aside: stepAside("The scan runs from the gateway on each connection."),
          validate: check("hosts"),
          content: (
            <HostsStep
              {...stepProps}
              projectId={projectId}
              app={AppConnection.SSH}
              connectionLabel="SSH"
              capability={GatewayCapability.CertificateScan}
            />
          )
        },
        {
          title: "Where to look",
          aside: stepAside(
            "Only certificate files are opened: .pem, .crt, .cer, .der, .p7b, .pfx, .p12, .jks and .keystore.",
            "The SSH user needs read access to these folders, such as through a group or ACL. Folders it can't read are listed in the scan."
          ),
          validate: check("folders"),
          content: <FoldersStep {...stepProps} />
        },
        {
          title: "Options",
          aside: stepAside(
            "Private keys aren't imported.",
            "Keystores protected by a password are listed as locked. Set the password on the installation and the file is scanned again."
          ),
          validate: check("options"),
          content: <OptionsStep {...stepProps} />
        }
      ];
    if (type === PkiDiscoveryType.Kubernetes)
      return [
        {
          title: "Clusters",
          aside: stepAside(
            "Each Kubernetes connection is one cluster. The scan runs from the gateway on that connection, which reads the cluster's TLS secrets and sends back only the certificates."
          ),
          validate: check("clusters"),
          content: (
            <HostsStep
              {...stepProps}
              projectId={projectId}
              app={AppConnection.Kubernetes}
              connectionLabel="Kubernetes"
              unit="cluster"
              capability={GatewayCapability.KubernetesCertificateScan}
            />
          )
        },
        {
          title: "Namespaces",
          aside: stepAside(
            "The scan reads secrets of type kubernetes.io/tls. The gateway sends Infisical only their certificates, so private keys never reach Infisical.",
            "The service account needs list on secrets in the namespaces it scans, and get on the kube-system namespace, which identifies the cluster.",
            "After each scan, the installation of a renewed secret shows only its current certificate, and the installation of a deleted secret is removed. Namespaces the service account can't list are reported in the scan, and their installations stay as they are."
          ),
          validate: check("namespaces"),
          content: (
            <NamespacesStep
              {...stepProps}
              projectId={projectId}
              savedNamespaces={isEdit ? (initial?.namespaces ?? []) : []}
            />
          )
        }
      ];
    if (type === PkiDiscoveryType.AwsAcm)
      return [
        {
          title: "Accounts",
          aside: stepAside(
            "Infisical calls AWS directly, so these connections need no gateway. The scan only reads from AWS.",
            "Each connection needs acm:ListCertificates, acm:DescribeCertificate and acm:GetCertificate."
          ),
          validate: check("accounts"),
          content: (
            <HostsStep
              {...stepProps}
              projectId={projectId}
              app={AppConnection.AWS}
              connectionLabel="AWS"
              unit="account"
            />
          )
        },
        {
          title: "Regions",
          aside: stepAside(
            "Every issued, expired, inactive or revoked ACM certificate is imported, up to 5,000 per region, with the load balancers, CloudFront distributions and other resources that use it. A FIPS instance skips regions where ACM has no FIPS endpoint.",
            "Certificates revoked in ACM show as Revoked. Certificates issued by Infisical keep Infisical's own status.",
            "A region a connection can't read is skipped and listed in the scan. After a complete read of a region, installations no longer in AWS are removed. Their certificates stay in your inventory."
          ),
          validate: check("regions"),
          content: <RegionsStep {...stepProps} projectId={projectId} />
        }
      ];
    if (type === PkiDiscoveryType.WindowsServer)
      return [
        {
          title: "Hosts",
          aside: stepAside("The scan runs from the gateway on each connection."),
          validate: check("hosts"),
          content: (
            <HostsStep
              {...stepProps}
              projectId={projectId}
              app={AppConnection.WinRM}
              connectionLabel="Windows (WinRM)"
              capability={GatewayCapability.WindowsCertificateScan}
            />
          )
        },
        {
          title: "Stores",
          aside: stepAside(
            "The scan reads the Local Machine certificate stores. Private keys aren't read or imported, and the installation only records whether a certificate has one.",
            "Stores the connection's account can't open are listed in the scan."
          ),
          validate: check("stores"),
          content: <StoresStep {...stepProps} />
        }
      ];
    return [
      {
        title: "Targets",
        aside: stepAside(
          "Each target is checked on every port listed, and any certificate served over TLS is imported with its chain."
        ),
        validate: check("targets"),
        content: <TargetsStep {...stepProps} />
      }
    ];
  };

  const pickType = (next: PkiDiscoveryType) => {
    setType(next);
    if (draft?.discoveryType === next) return;
    const fresh = jobDraft(next);
    setInitial(fresh);
    setDraft(fresh);
    setErrors({});
  };

  const steps: MultiStepStep[] = [
    ...(isEdit
      ? []
      : [
          {
            title: "Type",
            heading: "Choose where to look for certificates",
            summary: type ? PKI_DISCOVERY_TYPE_MAP[type].name : undefined,
            disabledReason: type ? undefined : "Choose a discovery type",
            render: ({ next }: { next: () => void }) => (
              <TilePicker
                layout="list"
                searchable={false}
                value={type}
                items={Object.values(PkiDiscoveryType).map((entry) => ({
                  value: entry,
                  title: PKI_DISCOVERY_TYPE_MAP[entry].name,
                  description: PKI_DISCOVERY_TYPE_MAP[entry].description,
                  media: <DiscoveryTypeIcon type={entry} />
                }))}
                onSelect={(value) => {
                  pickType(value as PkiDiscoveryType);
                  next();
                }}
              />
            )
          } satisfies MultiStepStep
        ]),
    ...typeSteps(),
    ...(stepProps && type
      ? [
          {
            title: "Details",
            summary: draft?.name || undefined,
            aside: stepAside("A scheduled job runs again at the interval you choose."),
            validate: check("details"),
            content: <DetailsStep {...stepProps} />
          },
          ...(isEdit
            ? []
            : [
                {
                  title: "Review",
                  aside: stepAside(
                    "You can edit every setting except the discovery type later from the job."
                  ),
                  content: draft ? <ReviewStep draft={draft} /> : null
                }
              ])
        ]
      : [])
  ];

  let completeLabel = "Continue";
  if (isEdit) completeLabel = "Save changes";
  else if (type) completeLabel = "Create job";

  const title = discovery
    ? `Edit ${discovery.name}`
    : `New ${type ? `${PKI_DISCOVERY_TYPE_MAP[type].name} ` : ""}discovery job`;

  const stepClose = useMultiStepClose();

  return (
    <>
      <MultiStep
        onCancel={stepClose.onCancel}
        variant="sheet"
        completeVariant={isEdit || type ? "accent" : "primary"}
        layout="aside"
        title={type ? <DiscoveryTypeLabel type={type}>{title}</DiscoveryTypeLabel> : title}
        badges={
          type ? (
            <DocumentationLink href={getDiscoveryDocsUrl(type)} subject="Certificate discovery" />
          ) : undefined
        }
        open
        step={step}
        onStepChange={stepClose.step((next) => {
          if (!isEdit && next === 0) setType(undefined);
          // A step's errors come from its own Continue, so a step reached again starts clean. Going forward keeps them,
          // because a jump that stops at a failing step sets its errors just before moving there.
          if (next < step) setErrors({});
          setStep(next);
        })}
        onOpenChange={stepClose.open((next) => {
          if (next) return;
          requestDiscard();
        })}
        description={type ? undefined : "Choose where to look for certificates."}
        completeLabel={completeLabel}
        onComplete={async () => {
          if (!draft) return;
          if (discovery)
            await saveEdit().catch(readableFailure("Couldn't update the discovery job."));
          else
            await create
              .mutateAsync(createJobDto(draft, projectId))
              .catch(readableFailure("Couldn't create the discovery job."));
          onClose();
        }}
        steps={steps}
      />
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        title="Discard discovery job?"
        description="Your changes to this discovery job will be lost."
      />
    </>
  );
};

export const DiscoveryJobSheet = ({
  open,
  projectId,
  discovery,
  onClose
}: {
  open: boolean;
  projectId: string;
  discovery?: TPkiDiscovery;
  onClose: () => void;
}) =>
  open ? (
    <JobSheet
      key={discovery?.id ?? "new"}
      projectId={projectId}
      discovery={discovery}
      onClose={onClose}
    />
  ) : null;
