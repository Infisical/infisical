import { ReactNode, useId, useState } from "react";
import { PlusIcon, XIcon } from "lucide-react";

import {
  Badge,
  Button,
  Combobox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle,
  IconButton,
  Input,
  Toggle
} from "@app/components/v3";
import { APP_CONNECTION_MAP } from "@app/helpers/appConnections";
import { TAvailableAppConnection } from "@app/hooks/api/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { useListAvailableAppConnections } from "@app/hooks/api/appConnections/queries";
import {
  PamDevicePostureCheck,
  PamDevicePostureProvider,
  TPamDevicePosturePolicy,
  TPamDevicePostureProviderConfig,
  TPamSentinelOnePostureProvider
} from "@app/hooks/api/pam";
import { useOrgConnectionCreation } from "@app/pages/organization/AppConnections/AppConnectionsPage/components/useOrgConnectionCreation";

import { ConnectionIcon, DisabledReason } from "../auto-approval/AutoApprovalLabels";
import { PolicyEditorProps } from "./types";

enum ProviderKind {
  Edr = "EDR"
}

const PROVIDERS: Record<
  PamDevicePostureProvider,
  {
    app: AppConnection.SentinelOne;
    kind: ProviderKind;
    requirement: string;
    create: () => TPamDevicePostureProviderConfig;
  }
> = {
  [PamDevicePostureProvider.SentinelOne]: {
    app: AppConnection.SentinelOne,
    kind: ProviderKind.Edr,
    requirement:
      "SentinelOne must be active on the device with protection on, and report no infection or active threats.",
    create: () => ({
      provider: PamDevicePostureProvider.SentinelOne,
      connectionId: "",
      checks: {
        [PamDevicePostureCheck.DiskEncrypted]: true,
        [PamDevicePostureCheck.MinimumOsVersion]: null
      }
    })
  }
};

const parseValue = (value: unknown): TPamDevicePosturePolicy | null => {
  if (!value || typeof value !== "object") return null;
  const policy = value as Partial<TPamDevicePosturePolicy>;
  return { providers: Array.isArray(policy.providers) ? policy.providers : [] };
};

const CheckRow = ({
  id,
  title,
  description,
  isChecked,
  onCheckedChange,
  children
}: {
  id: string;
  title: string;
  description: string;
  isChecked: boolean;
  onCheckedChange?: (checked: boolean) => void;
  children?: ReactNode;
}) => (
  <div className="flex flex-col gap-3">
    <Field orientation="horizontal">
      <FieldContent>
        <FieldTitle>{title}</FieldTitle>
        <FieldDescription>{description}</FieldDescription>
      </FieldContent>
      <Toggle
        id={id}
        aria-label={title}
        variant="pam"
        checked={isChecked}
        onCheckedChange={(checked) => onCheckedChange?.(checked)}
      />
    </Field>
    {isChecked && children}
  </div>
);

const SentinelOneChecks = ({
  idPrefix,
  config,
  onChange
}: {
  idPrefix: string;
  config: TPamSentinelOnePostureProvider;
  onChange: (next: TPamSentinelOnePostureProvider) => void;
}) => {
  const updateChecks = (next: Partial<TPamSentinelOnePostureProvider["checks"]>) =>
    onChange({ ...config, checks: { ...config.checks, ...next } });
  const minOs = config.checks[PamDevicePostureCheck.MinimumOsVersion];

  return (
    <>
      <CheckRow
        id={`${idPrefix}-sentinelone-disk-encrypted`}
        title="Disk Encrypted"
        description="SentinelOne reports the disk as encrypted (FileVault on macOS, BitLocker on Windows)."
        isChecked={config.checks[PamDevicePostureCheck.DiskEncrypted]}
        onCheckedChange={(checked) =>
          updateChecks({ [PamDevicePostureCheck.DiskEncrypted]: checked })
        }
      />
      <CheckRow
        id={`${idPrefix}-sentinelone-min-os`}
        title="Minimum OS Version"
        description="Devices below these versions are denied. Leave a platform empty to allow any version."
        isChecked={minOs !== null}
        onCheckedChange={(checked) =>
          updateChecks({
            [PamDevicePostureCheck.MinimumOsVersion]: checked ? { macos: "15.0" } : null
          })
        }
      >
        <div className="grid grid-cols-2 gap-3">
          <Field>
            <FieldLabel htmlFor={`${idPrefix}-sentinelone-min-macos`}>macOS</FieldLabel>
            <Input
              id={`${idPrefix}-sentinelone-min-macos`}
              placeholder="15.0"
              value={minOs?.macos ?? ""}
              onChange={(e) =>
                updateChecks({
                  [PamDevicePostureCheck.MinimumOsVersion]: { ...minOs, macos: e.target.value }
                })
              }
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={`${idPrefix}-sentinelone-min-windows`}>Windows</FieldLabel>
            <Input
              id={`${idPrefix}-sentinelone-min-windows`}
              placeholder="10.0.22631"
              value={minOs?.windows ?? ""}
              onChange={(e) =>
                updateChecks({
                  [PamDevicePostureCheck.MinimumOsVersion]: { ...minOs, windows: e.target.value }
                })
              }
            />
          </Field>
        </div>
      </CheckRow>
    </>
  );
};

const ProviderCard = ({
  config,
  onChange,
  onRemove
}: {
  config: TPamDevicePostureProviderConfig;
  onChange: (next: TPamDevicePostureProviderConfig) => void;
  onRemove: () => void;
}) => {
  const idPrefix = useId();
  const { app, kind, requirement } = PROVIDERS[config.provider];
  const { name } = APP_CONNECTION_MAP[app];
  const { data: connections = [], isPending } = useListAvailableAppConnections(app, undefined);
  const connectionCreation = useOrgConnectionCreation<TAvailableAppConnection>(app, (connection) =>
    onChange({ ...config, connectionId: connection.id })
  );

  return (
    <div className="flex flex-col gap-5 rounded-md border border-border p-4">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <ConnectionIcon app={app} className="size-5" />
          <span className="text-sm font-medium text-foreground">{name}</span>
          <Badge variant="outline">{kind}</Badge>
          <IconButton
            variant="ghost"
            size="xs"
            aria-label={`Remove ${name}`}
            className="ml-auto text-muted hover:text-danger"
            onClick={onRemove}
          >
            <XIcon className="size-4" />
          </IconButton>
        </div>
        <FieldDescription>{requirement}</FieldDescription>
      </div>

      <Field>
        <FieldLabel>Connection</FieldLabel>
        <Combobox
          modal
          isClearable={false}
          aria-label={`${name} connection`}
          isLoading={isPending}
          value={connections.find((connection) => connection.id === config.connectionId) ?? null}
          onValueChange={(connection) => onChange({ ...config, connectionId: connection.id })}
          options={connections}
          placeholder="Select a connection..."
          getOptionLabel={(connection) => connection.name}
          getOptionValue={(connection) => connection.id}
          creation={connectionCreation}
        />
        <FieldDescription>
          Infisical uses this connection to look up the device in {name}.
        </FieldDescription>
      </Field>

      {config.connectionId && (
        <Field>
          <FieldLabel>Checks</FieldLabel>
          <div className="flex flex-col gap-4">
            <SentinelOneChecks idPrefix={idPrefix} config={config} onChange={onChange} />
          </div>
        </Field>
      )}
    </div>
  );
};

const AddProviderMenu = ({
  providers,
  onAdd
}: {
  providers: TPamDevicePostureProviderConfig[];
  onAdd: (config: TPamDevicePostureProviderConfig) => void;
}) => {
  const available = Object.values(PamDevicePostureProvider).filter(
    (provider) => !providers.some((p) => p.provider === provider)
  );

  return (
    <DisabledReason
      reason={available.length === 0 ? "Every available provider is already added." : undefined}
    >
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild disabled={available.length === 0}>
          <Button type="button" variant="outline" size="sm">
            <PlusIcon />
            Add Provider
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {available.map((provider) => {
            const { app, kind } = PROVIDERS[provider];
            return (
              <DropdownMenuItem key={provider} onClick={() => onAdd(PROVIDERS[provider].create())}>
                <ConnectionIcon app={app} className="size-4" />
                {APP_CONNECTION_MAP[app].name}
                <span className="ml-auto text-xs text-muted">{kind}</span>
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </DisabledReason>
  );
};

export const DevicePosturePolicyEditor = ({
  label,
  description,
  value,
  onChange
}: PolicyEditorProps) => {
  const providers = parseValue(value)?.providers ?? [];
  const [isPicking, setIsPicking] = useState(false);
  const isEnabled = providers.length > 0 || isPicking;

  const setProviders = (next: TPamDevicePostureProviderConfig[]) => {
    setIsPicking(false);
    onChange(next.length > 0 ? { providers: next } : null);
  };

  return (
    <div className="flex flex-col gap-3">
      <Field orientation="horizontal" className="items-center!">
        <FieldContent>
          <FieldTitle>{label}</FieldTitle>
          <FieldDescription>{description}</FieldDescription>
        </FieldContent>
        <Toggle
          checked={isEnabled}
          variant="pam"
          onCheckedChange={(checked) => {
            setIsPicking(checked);
            if (!checked) onChange(null);
          }}
        />
      </Field>
      {isEnabled && (
        <Field>
          <div className="flex items-center justify-between gap-4">
            <FieldLabel>Providers</FieldLabel>
            <AddProviderMenu
              providers={providers}
              onAdd={(config) => setProviders([...providers, config])}
            />
          </div>
          {providers.length === 0 ? (
            <div className="rounded-md border border-border p-8 text-center text-sm text-muted">
              No device posture providers added.
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {providers.map((config, index) => (
                <ProviderCard
                  key={config.provider}
                  config={config}
                  onChange={(next) =>
                    setProviders(providers.map((p, i) => (i === index ? next : p)))
                  }
                  onRemove={() => setProviders(providers.filter((_, i) => i !== index))}
                />
              ))}
            </div>
          )}
          <FieldDescription>The device must pass the checks of every provider.</FieldDescription>
        </Field>
      )}
    </div>
  );
};
