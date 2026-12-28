import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { Field, FieldSet } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Grid, Stack } from "@infisical/cipher/ui/layout";
import { Select } from "@infisical/cipher/ui/select";
import { Switch } from "@infisical/cipher/ui/switch";
import { TagsInput } from "@infisical/cipher/ui/tags-input";
import { SmallText } from "@infisical/cipher/ui/text";
import { Textarea } from "@infisical/cipher/ui/textarea";

import {
  cleanOutputMasking,
  COLUMN_RULE_SHAPES,
  columnModeSwitchWarning,
  columnRuleError,
  parseOutputMasking,
  type TOutputMasking
} from "@app/helpers/pamColumnMasking";
import { policyNumberError } from "@app/helpers/pamPolicies";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import {
  PamAccountType,
  PamColumnMaskingMode,
  PamDevicePostureCheck,
  PamDevicePostureProvider,
  PamOutputMaskingPreset,
  type TPamDevicePosturePolicy,
  type TPamDevicePostureProviderConfig,
  type TPamPolicyDescriptor,
  type TPamSentinelOnePostureProvider
} from "@app/hooks/api/pam";

import { ConnectionCombobox } from "../../components/connection-combobox";
import { useOrgConnectionCreateAction } from "../../components/connection-create-action";
import { ProviderLabel, providerOf } from "../../components/provider-label";
import { useV4Adapter } from "../../data/adapters";

export type PolicyEditorProps = {
  policy: TPamPolicyDescriptor;
  accountType: PamAccountType;
  value: unknown;
  onChange: (value: unknown) => void;
};

const DEFAULT_PATTERN_PLACEHOLDER =
  "rm\\s+-rf.*\npassword\\s*=\\s*\\S+\n\\b\\d{3}-\\d{2}-\\d{4}\\b";
const SQL_PATTERN_PLACEHOLDER = "^\\s*drop\\b\n\\btruncate\\b\n^\\s*grant\\b";
const COMMAND_BLOCKING_PLACEHOLDERS: Partial<Record<PamAccountType, string>> = {
  [PamAccountType.Snowflake]: SQL_PATTERN_PLACEHOLDER,
  [PamAccountType.ClickHouse]: SQL_PATTERN_PLACEHOLDER
};
const MASKING_PLACEHOLDER = "acme_[a-z0-9]{24}\ninternal-vault://\\S+";

export const BooleanPolicyEditor = ({ policy, value, onChange }: PolicyEditorProps) => (
  <Switch
    layout="row"
    label={policy.label}
    description={policy.description}
    checked={value === true}
    onCheckedChange={onChange}
  />
);

const NumberPolicyEditor = ({
  policy,
  value,
  onChange,
  placeholder
}: PolicyEditorProps & { placeholder: string }) => (
  <Field label={policy.label} description={policy.description} error={policyNumberError(value)}>
    <Input
      type="number"
      width="sm"
      placeholder={placeholder}
      value={typeof value === "number" ? String(value) : ""}
      onChange={(event) => onChange(event.target.value === "" ? null : Number(event.target.value))}
      onWheel={(event) => event.currentTarget.blur()}
    />
  </Field>
);

export const DurationPolicyEditor = (props: PolicyEditorProps) => (
  <NumberPolicyEditor {...props} placeholder="3600" />
);

export const MaxRowsReturnedEditor = (props: PolicyEditorProps) => (
  <NumberPolicyEditor {...props} placeholder="1000" />
);

export const MaxAccessDurationEditor = (props: PolicyEditorProps) => (
  <NumberPolicyEditor {...props} placeholder="604800" />
);

export const CommandBlockingEditor = ({
  policy,
  accountType,
  value,
  onChange
}: PolicyEditorProps) => (
  <Field label={policy.label} description={policy.description}>
    <Textarea
      mono
      rows={5}
      placeholder={COMMAND_BLOCKING_PLACEHOLDERS[accountType] ?? DEFAULT_PATTERN_PLACEHOLDER}
      value={typeof value === "string" ? value : ""}
      onChange={(event) => onChange(event.target.value)}
    />
  </Field>
);

const PRESETS: { value: PamOutputMaskingPreset; label: string; meta: string }[] = [
  {
    value: PamOutputMaskingPreset.AccountCredentials,
    label: "Account credentials",
    meta: "password, keys, tokens"
  },
  { value: PamOutputMaskingPreset.Email, label: "Email addresses", meta: "jane@acme.com" },
  { value: PamOutputMaskingPreset.PhoneNumber, label: "Phone numbers", meta: "(555) 123-4567" },
  { value: PamOutputMaskingPreset.Ssn, label: "Social Security numbers", meta: "123-45-6789" },
  {
    value: PamOutputMaskingPreset.CreditCard,
    label: "Credit card numbers",
    meta: "4111 1111 1111 1111"
  },
  { value: PamOutputMaskingPreset.IpAddress, label: "IPv4 addresses", meta: "192.168.1.10" },
  { value: PamOutputMaskingPreset.Jwt, label: "JSON Web Tokens", meta: "header.payload.signature" },
  {
    value: PamOutputMaskingPreset.ConnectionString,
    label: "Connection string passwords",
    meta: "passwords in URLs"
  }
];

const COLUMNS_OFF = "off";

export const OutputMaskingPolicyEditor = ({
  policy,
  accountType,
  value,
  onChange
}: PolicyEditorProps) => {
  const { presets, patterns, columns } = parseOutputMasking(value);
  const shape = COLUMN_RULE_SHAPES[accountType];
  const [ruleError, setRuleError] = useState<string | undefined>();
  const [modeSwitch, setModeSwitch] = useState<{ mode: string; warning: string } | null>(null);
  const [isModeSwitchOpen, setIsModeSwitchOpen] = useState(false);
  const update = (next: TOutputMasking) => onChange(cleanOutputMasking(next));
  const toColumnMode = (mode: string) =>
    mode === COLUMNS_OFF ? null : (mode as PamColumnMaskingMode);
  const applyMode = (mode: string) => {
    const columnMode = toColumnMode(mode);
    setRuleError(undefined);
    update({
      presets,
      patterns,
      columns: columnMode
        ? { mode: columnMode, rules: columns?.mode === columnMode ? columns.rules : [] }
        : undefined
    });
  };
  const nounPlural = shape?.noun === "field" ? "fields" : "columns";
  const nounTitle = shape?.noun === "field" ? "Fields" : "Columns";

  return (
    <FieldSet legend={policy.label} description={policy.description}>
      <Stack gap={16}>
        {shape && (
          <Field
            label={nounTitle}
            description={
              columns &&
              (columns.mode === PamColumnMaskingMode.MaskListed
                ? shape.maskListedHelp
                : shape.showOnlyHelp)
            }
          >
            <Stack gap={8}>
              <Select
                label={nounTitle}
                options={[
                  { value: COLUMNS_OFF, label: "Off" },
                  {
                    value: PamColumnMaskingMode.ShowOnlyListed,
                    label: `Show only listed ${nounPlural} (recommended)`
                  },
                  {
                    value: PamColumnMaskingMode.MaskListed,
                    label: `Mask listed ${nounPlural} (best effort)`
                  }
                ]}
                value={columns?.mode ?? COLUMNS_OFF}
                onChange={(mode: string) => {
                  const warning = columnModeSwitchWarning(shape, columns, toColumnMode(mode));
                  if (!warning) {
                    applyMode(mode);
                    return;
                  }
                  setModeSwitch({ mode, warning });
                  setIsModeSwitchOpen(true);
                }}
              />
              {columns && (
                <Field
                  label={`${nounTitle} to ${columns.mode === PamColumnMaskingMode.MaskListed ? "mask" : "show"}`}
                  description={`One ${shape.format} per entry. Use * as a wildcard inside a name, such as ${shape.wildcardExample}. Matching ignores case.`}
                  error={ruleError}
                >
                  <TagsInput
                    mono
                    label={`${nounTitle} to ${columns.mode === PamColumnMaskingMode.MaskListed ? "mask" : "show"}`}
                    placeholder={shape.placeholder}
                    value={columns.rules}
                    invalid={Boolean(ruleError)}
                    validate={(rule, existing) =>
                      columnRuleError(shape, rule, existing) ?? undefined
                    }
                    onValidationChange={setRuleError}
                    onValueChange={(rules) =>
                      update({ presets, patterns, columns: { ...columns, rules } })
                    }
                  />
                </Field>
              )}
            </Stack>
          </Field>
        )}
        <Field label="Presets">
          <Combobox
            multiple
            label="Presets"
            placeholder="Select presets..."
            clearable
            clearLabel="Clear all presets"
            options={PRESETS}
            value={presets}
            onValueChange={(selection) =>
              update({ patterns, columns, presets: selection as PamOutputMaskingPreset[] })
            }
          />
        </Field>
        <Field
          label="Custom patterns"
          description="One regex per line, masked in addition to the presets."
        >
          <Textarea
            mono
            rows={3}
            placeholder={MASKING_PLACEHOLDER}
            value={patterns}
            onChange={(event) => update({ presets, columns, patterns: event.target.value })}
          />
        </Field>
        <AlertDialog open={isModeSwitchOpen} onOpenChange={setIsModeSwitchOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Clear Listed {nounTitle}?</AlertDialogTitle>
              <AlertDialogDescription>{modeSwitch?.warning}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => modeSwitch && applyMode(modeSwitch.mode)}
              >
                {modeSwitch?.mode === COLUMNS_OFF ? "Turn Off" : "Switch Mode"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        <Alert tone="warn" title="Output masking is best effort">
          {shape
            ? `Masking hides values from accidental exposure, such as an AI agent reading query results. A user who wants to see them can get around patterns and Mask listed ${nounPlural}, for example by encoding the data first, and can work out a masked value by filtering on its ${shape.noun}. Restrict data an account must never see with database grants.`
            : "Masking hides values from accidental exposure, such as an AI agent reading command output. A user who wants to see them can get around it, for example by encoding the data first."}
        </Alert>
      </Stack>
    </FieldSet>
  );
};

enum ProviderKind {
  Edr = "EDR"
}

const POSTURE_PROVIDERS: Record<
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

const parseDevicePosture = (value: unknown): TPamDevicePosturePolicy | null => {
  if (!value || typeof value !== "object") return null;
  const policy = value as Partial<TPamDevicePosturePolicy>;
  return { providers: Array.isArray(policy.providers) ? policy.providers : [] };
};

const providerName = (app: AppConnection) => providerOf("app-connection", app)?.name ?? app;

const SentinelOneChecks = ({
  config,
  onChange
}: {
  config: TPamSentinelOnePostureProvider;
  onChange: (next: TPamSentinelOnePostureProvider) => void;
}) => {
  const updateChecks = (next: Partial<TPamSentinelOnePostureProvider["checks"]>) =>
    onChange({ ...config, checks: { ...config.checks, ...next } });
  const minOs = config.checks[PamDevicePostureCheck.MinimumOsVersion];

  return (
    <Stack gap={16}>
      <Switch
        layout="row"
        label="Disk encrypted"
        description="SentinelOne reports the disk as encrypted (FileVault on macOS, BitLocker on Windows)."
        checked={config.checks[PamDevicePostureCheck.DiskEncrypted]}
        onCheckedChange={(checked) =>
          updateChecks({ [PamDevicePostureCheck.DiskEncrypted]: checked })
        }
      />
      <Switch
        layout="row"
        label="Minimum OS version"
        description="Devices below these versions are denied. Leave a platform empty to allow any version."
        checked={minOs !== null}
        onCheckedChange={(checked) =>
          updateChecks({
            [PamDevicePostureCheck.MinimumOsVersion]: checked ? { macos: "15.0" } : null
          })
        }
      />
      {minOs !== null && (
        <Grid columns={2} gap={12}>
          <Field label="macOS">
            <Input
              mono
              placeholder="15.0"
              value={minOs?.macos ?? ""}
              onChange={(event) =>
                updateChecks({
                  [PamDevicePostureCheck.MinimumOsVersion]: { ...minOs, macos: event.target.value }
                })
              }
            />
          </Field>
          <Field label="Windows">
            <Input
              mono
              placeholder="10.0.22631"
              value={minOs?.windows ?? ""}
              onChange={(event) =>
                updateChecks({
                  [PamDevicePostureCheck.MinimumOsVersion]: {
                    ...minOs,
                    windows: event.target.value
                  }
                })
              }
            />
          </Field>
        </Grid>
      )}
    </Stack>
  );
};

const PostureProviderCard = ({
  config,
  onChange,
  onRemove
}: {
  config: TPamDevicePostureProviderConfig;
  onChange: (next: TPamDevicePostureProviderConfig) => void;
  onRemove: () => void;
}) => {
  const { app, kind, requirement } = POSTURE_PROVIDERS[config.provider];
  const name = providerName(app);
  const { data: connections = [], isPending } = useV4Adapter(
    "pamAccess"
  ).useDevicePostureConnections(app, undefined);
  const create = useOrgConnectionCreateAction({
    app,
    onCreated: (connection) => onChange({ ...config, connectionId: connection.id })
  });
  const options = [
    ...connections,
    ...create.created.filter((entry) => !connections.some(({ id }) => id === entry.id))
  ];

  return (
    <Card
      size="sm"
      title={<ProviderLabel kind="app-connection" value={app} />}
      badges={<Badge tone="outline">{kind}</Badge>}
      action={
        <Button
          variant="ghost"
          size="icon-xs"
          iconOnly
          icon="x"
          aria-label={`Remove ${name}`}
          onClick={onRemove}
        />
      }
    >
      <Stack gap={16}>
        <SmallText muted>{requirement}</SmallText>
        <Field
          label="Connection"
          description={`Infisical uses this connection to look up the device in ${name}.`}
        >
          <ConnectionCombobox
            label={`${name} connection`}
            placeholder="Select a connection"
            connections={options}
            app={app}
            value={config.connectionId}
            loading={isPending}
            footer={create.footer}
            onChange={(connectionId) => onChange({ ...config, connectionId })}
          />
        </Field>
        {config.connectionId && (
          <Field group label="Checks">
            <SentinelOneChecks config={config} onChange={onChange} />
          </Field>
        )}
      </Stack>
      {create.sheet}
    </Card>
  );
};

export const DevicePosturePolicyEditor = ({ policy, value, onChange }: PolicyEditorProps) => {
  const parsed = parseDevicePosture(value);
  const providers = parsed?.providers ?? [];
  const available = Object.values(PamDevicePostureProvider).filter(
    (provider) => !providers.some((entry) => entry.provider === provider)
  );
  const setProviders = (next: TPamDevicePostureProviderConfig[]) => onChange({ providers: next });

  return (
    <Stack gap={12}>
      <Switch
        layout="row"
        label={policy.label}
        description={policy.description}
        checked={parsed !== null}
        onCheckedChange={(checked) => onChange(checked ? { providers: [] } : null)}
      />
      {parsed && (
        <Field
          group
          label="Providers"
          description="The device must pass the checks of every provider."
          actions={
            available.length ? (
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline" size="sm" icon="plus">
                    Add provider
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {available.map((provider) => {
                    const { app, kind, create } = POSTURE_PROVIDERS[provider];
                    return (
                      <DropdownMenuItem
                        key={provider}
                        description={kind}
                        onSelect={() => setProviders([...providers, create()])}
                      >
                        <ProviderLabel kind="app-connection" value={app} />
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <Button
                variant="outline"
                size="sm"
                icon="plus"
                disabledReason="Every available provider is already added"
              >
                Add provider
              </Button>
            )
          }
        >
          {providers.length === 0 ? (
            <SmallText muted>No device posture providers added.</SmallText>
          ) : (
            <Stack gap={12}>
              {providers.map((config, index) => (
                <PostureProviderCard
                  key={config.provider}
                  config={config}
                  onChange={(next) =>
                    setProviders(providers.map((entry, i) => (i === index ? next : entry)))
                  }
                  onRemove={() => setProviders(providers.filter((_, i) => i !== index))}
                />
              ))}
            </Stack>
          )}
        </Field>
      )}
    </Stack>
  );
};
