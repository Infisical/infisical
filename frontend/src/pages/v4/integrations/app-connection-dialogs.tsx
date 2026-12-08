import { useId, useRef, useState } from "react";
import {
  type Control,
  Controller,
  type FieldValues,
  get,
  useForm,
  useWatch
} from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { TilePicker } from "@infisical/cipher/patterns/tile-picker";
import { Alert, AlertDescription } from "@infisical/cipher/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  DiscardChangesAlertDialog
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Code } from "@infisical/cipher/ui/code";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field, FieldSet } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { DataList } from "@infisical/cipher/ui/list";
import { Loader } from "@infisical/cipher/ui/loader";
import { SecretInput } from "@infisical/cipher/ui/secret-input";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Switch } from "@infisical/cipher/ui/switch";
import { Textarea } from "@infisical/cipher/ui/textarea";
import { formatDistanceToNowStrict } from "date-fns";

import { EnterpriseAppConnectionsUpgradeIntent } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import {
  OrgGatewayPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";
import {
  APP_CONNECTION_MAP,
  isFederatedAppConnection,
  POPULAR_APP_CONNECTIONS
} from "@app/helpers/appConnections";
import { AppConnection } from "@app/hooks/api/appConnections/enums";
import type {
  TAppConnection,
  TCreateAppConnectionDTO,
  TUpdateAppConnectionDTO
} from "@app/hooks/api/appConnections/types";
import { GitHubConnectionMethod } from "@app/hooks/api/appConnections/types/github-connection";
import { AppConnectionCredentialRotationStatus } from "@app/hooks/api/appConnections/types/root-connection-enums";
import type { ProjectType } from "@app/hooks/api/projects/types";
import { genericAppConnectionFieldsSchema } from "@app/lib/schemas/app-connections";
import {
  AppConnectionForm,
  type AppConnectionFieldPreset,
  type AppConnectionFormHandle,
  type AppConnectionFormValues,
  type AppConnectionMethodPreset,
  type AppConnectionPreset,
  credentialsPayload,
  storedFormCredentials
} from "@app/pages/v4/components/app-connection-form";
import { OptionSelect } from "@app/pages/v4/components/option-select";

import { useOrgId, useOrgPermission } from "../access/permissions";
import { errorMessage, failed, saved } from "../access/toast";
import { ProviderIcon } from "../components/provider-icon";
import { ProviderLabel } from "../components/provider-label";
import { useV4Adapter } from "../data/adapters";
import { CONNECTION_GATEWAYS } from "../data/integrations/connection-presets";
import {
  connectionRedirect,
  startConnectionRedirect
} from "../data/integrations/connection-redirect";
import { rotateAtLocal, rotateAtOptions } from "../data/integrations/presets/shared";
import { useUpgradeGate } from "../license";
import { GatewayPicker, type GatewayPickerValue } from "../networking/gateway-picker";
import { APP_CONNECTION_DESCRIPTIONS } from "./app-connection-descriptions";
import {
  DatabricksScopesField,
  FederatedSetup,
  useConnectionPreset,
  usePlatformManagedConfirmation,
  useRotationConfirmation
} from "./app-connection-extras";
import {
  appName,
  credentialsBlock,
  methodName,
  methodPreset,
  storedScopes,
  verifyCredentials
} from "./app-connection-model";
import {
  clearDeletedGitHubApp,
  gitHubInstanceOf,
  hasResumedGitHubForm,
  useGitHubAppCreation,
  useResumedGitHubForm
} from "./github-app-model";
import { GitHubAppsField } from "./github-apps";

const scopesPayload = (scopes: string[]) => (scopes.length ? { scopes } : {});

const NO_GATEWAY: GatewayPickerValue = { gatewayId: null, gatewayPoolId: null };
const GATEWAY_REQUIRED = "Select a gateway";

/** The gateway field for an app whose main form offers one, shown where main shows it. */
const useGatewaySupport = (app?: AppConnection, visible = true) => {
  const orgId = useOrgId();
  const { data: subscription } = useV4Adapter("networking").useSubscription(orgId);
  const { permission } = useOrgPermission();
  const gateway = app ? CONNECTION_GATEWAYS[app] : undefined;
  if (!gateway || !visible || (gateway.planGated && !subscription?.gateway)) return undefined;
  return {
    required: Boolean(gateway.required),
    description: gateway.description,
    disabledReason: permission.can(
      OrgGatewayPermissionActions.AttachGateways,
      OrgPermissionSubjects.Gateway
    )
      ? undefined
      : "You don't have permission to attach gateways."
  };
};

type GatewaySupport = NonNullable<ReturnType<typeof useGatewaySupport>>;

const GatewayField = ({
  support,
  value,
  onChange,
  disabled,
  error
}: {
  support: GatewaySupport;
  value: GatewayPickerValue;
  onChange: (value: GatewayPickerValue) => void;
  disabled?: boolean;
  error?: string;
}) => (
  <Field label="Gateway" description={support.disabledReason ?? support.description} error={error}>
    <GatewayPicker
      label="Gateway"
      value={value}
      onChange={onChange}
      required={support.required}
      invalid={Boolean(error)}
      disabled={disabled || Boolean(support.disabledReason)}
    />
  </Field>
);

const gatewayMissing = (support: GatewaySupport | undefined, value: GatewayPickerValue) =>
  Boolean(support?.required && !value.gatewayId && !value.gatewayPoolId);

export const RotationBadge = ({ row }: { row: TAppConnection }) => {
  const { rotation } = row;
  if (!rotation) return null;
  if (!row.isAutoRotationEnabled) return <Badge tone="soft">Auto-rotation off</Badge>;
  if (rotation.rotationStatus === AppConnectionCredentialRotationStatus.Failed)
    return (
      <Badge reason={rotation.lastRotationMessage ?? "The last rotation failed."} tone="bad" dot>
        Rotation failed
      </Badge>
    );
  const next = new Date(rotation.nextRotationAt);
  const daysLeft = (next.getTime() - Date.now()) / 86_400_000;
  if (daysLeft < 0) return <Badge tone="info">Rotating</Badge>;
  return (
    <Badge tone={daysLeft >= 7 ? "info" : "warn"}>
      Rotates in {formatDistanceToNowStrict(next)}
    </Badge>
  );
};

const AppPicker = ({
  projectType,
  onPick
}: {
  projectType?: ProjectType;
  onPick: (app: AppConnection) => void;
}) => {
  const orgId = useOrgId();
  const { data: options = [], isPending } =
    useV4Adapter("integrations").useConnectionOptions(projectType);
  const { data: subscription } = useV4Adapter("networking").useSubscription(orgId);
  const { openUpgradeGate, upgradeGate } = useUpgradeGate();
  if (isPending) return <Loader label="Loading apps" />;
  const items = options
    .map((option) => option.app)
    .sort((a, b) => appName(a).localeCompare(appName(b)))
    .map((app) => {
      const { name, image, category, aliases } = APP_CONNECTION_MAP[app];
      return {
        value: app,
        title: name,
        description: APP_CONNECTION_DESCRIPTIONS[app],
        category,
        media: <ProviderIcon icon={image} alt="" size="fill" />,
        popular: POPULAR_APP_CONNECTIONS.includes(app),
        keywords: [app, ...(aliases ?? [])]
      };
    });
  return (
    <>
      <TilePicker
        items={items}
        mediaStyle="logo"
        onSelect={(app) => {
          if (
            APP_CONNECTION_MAP[app as AppConnection].enterprise &&
            subscription &&
            !subscription.enterpriseAppConnections
          ) {
            openUpgradeGate({
              paywallKey: "organization.app-connection-list",
              intent: EnterpriseAppConnectionsUpgradeIntent
            });
            return;
          }
          onPick(app as AppConnection);
        }}
        searchLabel="Search apps"
        searchPlaceholder="Search apps..."
        noun="apps"
      />
      {upgradeGate}
    </>
  );
};

/** The federated connection step after creating it: verify it, or close and verify later. */
const VerifyConnectionStep = ({
  connection,
  pending,
  onPendingChange,
  onClose,
  onVerified = onClose
}: {
  connection: TAppConnection;
  pending: boolean;
  onPendingChange: (pending: boolean) => void;
  onClose: () => void;
  onVerified?: () => void;
}) => {
  const updateConnection = useV4Adapter("integrations").useUpdateConnection();
  const [failure, setFailure] = useState("");
  const verify = async () => {
    setFailure("");
    onPendingChange(true);
    try {
      await updateConnection.mutateAsync({
        connectionId: connection.id,
        app: connection.app,
        credentials: verifyCredentials(connection) as TAppConnection["credentials"]
      });
      saved(`${connection.name} verified`);
      onVerified();
    } catch (error) {
      setFailure(errorMessage(error) ?? "Couldn't verify this connection. Try again.");
    } finally {
      onPendingChange(false);
    }
  };
  return (
    <>
      <SheetBody>
        <Stack gap={16}>
          <FederatedSetup connection={connection} />
          {failure && (
            <Alert variant="destructive">
              <AlertDescription>{failure}</AlertDescription>
            </Alert>
          )}
        </Stack>
      </SheetBody>
      <SheetFooter>
        <Button variant="primary" loading={pending} onClick={verify}>
          {failure ? "Retry verification" : "Verify connection"}
        </Button>
        <Button
          variant="outline"
          onClick={onClose}
          disabledReason={pending ? "Wait for the verification to finish" : undefined}
        >
          Close
        </Button>
      </SheetFooter>
    </>
  );
};

type GatewayState = {
  support: NonNullable<ReturnType<typeof useGatewaySupport>>;
  value: GatewayPickerValue;
  error?: string;
  onChange: (next: GatewayPickerValue) => void;
};

/** The fields a few apps add under the method's own: Databricks scopes, GitHub Apps and a gateway. */
const ConnectionExtras = ({
  app,
  scopes,
  onScopesChange,
  gateway,
  gitHubApps,
  pending
}: {
  app: AppConnection;
  scopes: string[];
  onScopesChange: (scopes: string[]) => void;
  gateway?: GatewayState;
  gitHubApps?: Pick<
    React.ComponentProps<typeof GitHubAppsField>,
    "projectId" | "readInstance" | "onCreate" | "onDeleted"
  >;
  pending: boolean;
}) => (
  <>
    {app === AppConnection.Databricks && (
      <DatabricksScopesField value={scopes} onChange={onScopesChange} disabled={pending} />
    )}
    {app === AppConnection.GitHub && gitHubApps && (
      <GitHubAppsField
        {...gitHubApps}
        throughGateway={Boolean(gateway?.value.gatewayId || gateway?.value.gatewayPoolId)}
        disabledReason={pending ? "Wait for the connection to save" : undefined}
      />
    )}
    {gateway && (
      <GatewayField
        support={gateway.support}
        value={gateway.value}
        disabled={pending}
        error={gateway.error}
        onChange={gateway.onChange}
      />
    )}
  </>
);

/** Creates a connection from a preset's form values, or undefined when the person backs out. */
const usePresetCreation = (projectId?: string) => {
  const createConnection = useV4Adapter("integrations").useCreateConnection();
  const rotation = useRotationConfirmation();
  const platformManaged = usePlatformManagedConfirmation();
  const create = async ({
    name,
    values,
    gateway,
    scopes,
    onGatewayMissing
  }: {
    name: string;
    values: AppConnectionFormValues;
    gateway: { support: ReturnType<typeof useGatewaySupport>; value: GatewayPickerValue };
    scopes: string[];
    onGatewayMissing: () => void;
  }) => {
    if (gatewayMissing(gateway.support, gateway.value)) {
      onGatewayMissing();
      throw new Error(`${name} is only reachable through a gateway.`);
    }
    if (values.isPlatformManagedCredentials && !(await platformManaged.confirm())) return undefined;
    if (values.isAutoRotationEnabled && !(await rotation.confirm())) return undefined;
    return createConnection
      .mutateAsync({
        ...values,
        credentials: { ...values.credentials, ...scopesPayload(scopes) },
        ...(gateway.support ? gateway.value : {}),
        projectId
      } as TCreateAppConnectionDTO)
      .catch((error: unknown) => {
        throw new Error(errorMessage(error));
      });
  };
  return {
    create,
    dialog: (
      <>
        {rotation.dialog}
        {platformManaged.dialog}
      </>
    )
  };
};

const addSheetTitle = (
  app?: AppConnection,
  created?: TAppConnection,
  preset?: AppConnectionPreset
) => {
  if (created)
    return (
      <ProviderLabel kind="app-connection" value={created.app}>
        Set up {created.name}
      </ProviderLabel>
    );
  if (!preset || !app) return "Add connection";
  return (
    <ProviderLabel kind="app-connection" value={app}>
      Add {preset.name} connection
    </ProviderLabel>
  );
};

/** The chosen app's form, with the fields some apps add and their own gateway and scope state. */
const PresetStep = ({
  preset,
  formId,
  returnTo,
  beforeRedirect,
  canCreateGitHubApp,
  projectId,
  option,
  resumeApp,
  pending,
  onDirtyChange,
  onExtrasChange,
  onPendingChange,
  onSubmitLabelChange,
  onCreated,
  onDone
}: {
  preset: AppConnectionPreset;
  formId: string;
  returnTo?: string;
  beforeRedirect?: () => void;
  canCreateGitHubApp: boolean;
  projectId?: string;
  option?: Record<string, unknown>;
  resumeApp?: AppConnection;
  pending: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onExtrasChange: (dirty: boolean) => void;
  onPendingChange: (pending: boolean) => void;
  onSubmitLabelChange: (label: string) => void;
  onCreated: (connection: TAppConnection) => void;
  onDone: (connection: TAppConnection) => void;
}) => {
  const app = preset.app as AppConnection;
  const formHandle = useRef<AppConnectionFormHandle>(null);
  const resumed = useResumedGitHubForm(resumeApp);
  const [method, setMethod] = useState(() => resumed?.values.method ?? preset.methods[0]?.value);
  const [initialGateway] = useState<GatewayPickerValue>(() => resumed?.gateway ?? NO_GATEWAY);
  const [gateway, setGateway] = useState(initialGateway);
  const isGatewayChanged = (next: GatewayPickerValue) =>
    next.gatewayId !== initialGateway.gatewayId ||
    next.gatewayPoolId !== initialGateway.gatewayPoolId;
  const [gatewayError, setGatewayError] = useState<string>();
  const [scopes, setScopes] = useState<string[]>([]);
  const gatewayVisible = CONNECTION_GATEWAYS[app]?.visible;
  const [gatewayShown, setGatewayShown] = useState(
    () =>
      gatewayVisible?.(resumed?.values ?? { credentials: preset.methods[0]?.credentials }) ?? true
  );
  const creation = usePresetCreation(projectId);
  const gatewaySupport = useGatewaySupport(app, gatewayShown);
  const createGitHubApp = useGitHubAppCreation({
    formHandle,
    gateway: gatewaySupport ? gateway : undefined,
    projectId,
    returnTo: returnTo ?? ""
  });
  return (
    <>
      <AppConnectionForm
        id={formId}
        preset={preset}
        handleRef={formHandle}
        initialValues={resumed?.values}
        redirect={
          returnTo
            ? connectionRedirect({
                returnTo,
                projectId,
                option,
                extras: gatewaySupport ? gateway : {},
                beforeRedirect
              })
            : undefined
        }
        onDirtyChange={onDirtyChange}
        onPendingChange={onPendingChange}
        onSubmitLabelChange={onSubmitLabelChange}
        onMethodChange={setMethod}
        gatewayVisible={gatewayVisible}
        onGatewayVisibleChange={setGatewayShown}
        onSubmit={async (values: AppConnectionFormValues) => {
          const connection = await creation.create({
            name: preset.name,
            values,
            gateway: { support: gatewaySupport, value: gateway },
            scopes,
            onGatewayMissing: () => setGatewayError(GATEWAY_REQUIRED)
          });
          if (!connection) return;
          if (isFederatedAppConnection(connection)) {
            onCreated(connection);
            return;
          }
          saved(`${preset.name} connection added`);
          onDone(connection);
        }}
      />
      <ConnectionExtras
        app={app}
        scopes={scopes}
        onScopesChange={(next) => {
          setScopes(next);
          onExtrasChange(next.length > 0 || isGatewayChanged(gateway));
        }}
        gateway={
          gatewaySupport && {
            support: gatewaySupport,
            value: gateway,
            error: gatewayError,
            onChange: (next) => {
              setGateway(next);
              setGatewayError(undefined);
              onExtrasChange(scopes.length > 0 || isGatewayChanged(next));
            }
          }
        }
        gitHubApps={
          method === GitHubConnectionMethod.App && returnTo && canCreateGitHubApp
            ? {
                projectId,
                onCreate: createGitHubApp,
                readInstance: () => gitHubInstanceOf(formHandle.current),
                onDeleted: (appId) => clearDeletedGitHubApp(formHandle.current, preset, appId)
              }
            : undefined
        }
        pending={pending}
      />
      {creation.dialog}
    </>
  );
};

/**
 * Picks an app, then creates the connection from its preset. Redirect methods (GitHub App install,
 * OAuth) come back to returnTo through the v4 callback route, and are left out without it.
 */
export const AddConnectionSheet = ({
  open,
  onOpenChange,
  returnTo,
  beforeRedirect,
  projectId,
  projectType,
  app,
  onCreated
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnTo?: string;
  /** Runs before a redirect method leaves the page, so the calling flow can save its draft. */
  beforeRedirect?: () => void;
  projectId?: string;
  projectType?: ProjectType;
  app?: AppConnection;
  /** Called with a new connection once it is usable: on create, or after a federated one verifies. */
  onCreated?: (connection: TAppConnection) => void;
}) => {
  const { data: options = [] } = useV4Adapter("integrations").useConnectionOptions(projectType);
  const formId = useId();
  const [selected, setSelected] = useState(app);
  const [dirty, setDirty] = useState(false);
  const [extrasDirty, setExtrasDirty] = useState(() => hasResumedGitHubForm(app));
  const [pending, setPending] = useState(false);
  const [submitLabel, setSubmitLabel] = useState("Create connection");
  const discardAction = useRef<() => void>(() => undefined);
  const [created, setCreated] = useState<TAppConnection>();
  const { preset, loading } = useConnectionPreset(selected, projectId, projectType);
  const option = options.find((entry) => entry.app === selected);

  const pick = (next: AppConnection | undefined) => {
    setDirty(false);
    setExtrasDirty(false);
    setSelected(next);
  };
  const close = () => {
    pick(app);
    setCreated(undefined);
    onOpenChange(false);
  };
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: !created && (dirty || extrasDirty),
    onDiscard: () => discardAction.current()
  });
  const request = (action: () => void) => {
    discardAction.current = action;
    requestDiscard();
  };
  const showForm = !created && preset && !loading;

  return (
    <div className="contents" onSubmit={(event) => event.stopPropagation()}>
      <Sheet open={open} onOpenChange={(next) => (next ? onOpenChange(true) : request(close))}>
        <SheetContent size={!created && !preset ? "lg" : "md"} pending={pending}>
          <SheetHeader>
            <SheetTitle>{addSheetTitle(selected, created, preset)}</SheetTitle>
          </SheetHeader>
          {created && (
            <VerifyConnectionStep
              connection={created}
              pending={pending}
              onPendingChange={setPending}
              onClose={close}
              onVerified={() => {
                onCreated?.(created);
                close();
              }}
            />
          )}
          {!created && !preset && (
            <SheetBody>
              {selected && loading ? (
                <Loader label="Loading" />
              ) : (
                <AppPicker projectType={projectType} onPick={pick} />
              )}
            </SheetBody>
          )}
          {showForm && (
            <>
              <SheetBody>
                <Stack gap={16}>
                  {!app && (
                    <Inline>
                      <Button
                        variant="outline"
                        size="sm"
                        icon="chev-left"
                        disabledReason={
                          pending ? "Wait for the connection to be created" : undefined
                        }
                        onClick={() => request(() => pick(undefined))}
                      >
                        Choose another app
                      </Button>
                    </Inline>
                  )}
                  <PresetStep
                    key={preset.app}
                    preset={preset}
                    formId={formId}
                    returnTo={returnTo}
                    beforeRedirect={beforeRedirect}
                    canCreateGitHubApp={!onCreated}
                    projectId={projectId}
                    option={option as Record<string, unknown> | undefined}
                    resumeApp={app}
                    pending={pending}
                    onDirtyChange={setDirty}
                    onExtrasChange={setExtrasDirty}
                    onPendingChange={setPending}
                    onSubmitLabelChange={setSubmitLabel}
                    onCreated={(connection) => {
                      setDirty(false);
                      setPending(false);
                      setCreated(connection);
                    }}
                    onDone={(connection) => {
                      onCreated?.(connection);
                      close();
                    }}
                  />
                </Stack>
              </SheetBody>
              <SheetFooter>
                <Button variant="primary" type="submit" form={formId} loading={pending}>
                  {submitLabel}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => request(close)}
                  disabledReason={pending ? "Wait for the connection to be created" : undefined}
                >
                  Cancel
                </Button>
              </SheetFooter>
            </>
          )}
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        title="Discard connection setup?"
        description="Your progress configuring this connection will be lost."
      />
    </div>
  );
};

const detailsSchema = genericAppConnectionFieldsSchema.pick({ name: true, description: true });

export const EditConnectionDetailsDialog = ({
  connection,
  onClose
}: {
  connection: TAppConnection;
  onClose: () => void;
}) => {
  const updateConnection = useV4Adapter("integrations").useUpdateConnection();
  const formId = useId();
  const [name, setName] = useState(connection.name);
  const [description, setDescription] = useState(connection.description ?? "");
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const dirty = name !== connection.name || description !== (connection.description ?? "");
  const parsed = detailsSchema.safeParse({ name, description });
  const issues = submitted ? parsed.error?.flatten().fieldErrors : undefined;
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: dirty,
    onDiscard: onClose
  });
  return (
    <>
      <Dialog open onOpenChange={(next) => !next && requestDiscard()}>
        <DialogContent pending={pending}>
          <DialogHeader>
            <DialogTitle>
              <ProviderLabel kind="app-connection" value={connection.app}>
                {`Edit ${appName(connection.app)} connection`}
              </ProviderLabel>
            </DialogTitle>
          </DialogHeader>
          <form
            id={formId}
            noValidate
            onSubmit={async (event) => {
              event.preventDefault();
              setSubmitted(true);
              if (!parsed.success) return;
              setPending(true);
              try {
                await updateConnection.mutateAsync({
                  connectionId: connection.id,
                  app: connection.app,
                  name: parsed.data.name,
                  description: parsed.data.description || null
                });
                saved(`${appName(connection.app)} connection updated`);
                onClose();
              } catch (error) {
                failed("Couldn't update this connection", error);
              } finally {
                setPending(false);
              }
            }}
          >
            <Stack gap={16}>
              <Field
                label="Name"
                description="Lowercase letters, numbers and dashes."
                error={issues?.name?.[0]}
              >
                <Input
                  value={name}
                  invalid={Boolean(issues?.name)}
                  autoComplete="off"
                  disabled={pending}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              <Field label="Description" optional error={issues?.description?.[0]}>
                <Textarea
                  rows={3}
                  value={description}
                  disabled={pending}
                  aria-invalid={Boolean(issues?.description) || undefined}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </Field>
            </Stack>
          </form>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <Button
              type="submit"
              form={formId}
              loading={pending}
              disabledReason={dirty ? undefined : "No changes to save."}
            >
              Save details
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        description="Your changes to this connection will be lost."
      />
    </>
  );
};

const CredentialField = ({
  control,
  spec
}: {
  control: Control<FieldValues>;
  spec: AppConnectionFieldPreset;
}) => (
  <Controller
    control={control}
    name={spec.name}
    render={({ field, formState }) => {
      const error: string | undefined = get(formState.errors, spec.name)?.message;
      if (spec.kind === "switch")
        return (
          <Switch
            ref={field.ref}
            label={spec.label}
            description={spec.description}
            checked={Boolean(field.value)}
            onCheckedChange={field.onChange}
          />
        );
      const text = field.value === undefined || field.value === null ? "" : String(field.value);
      let input: React.ReactNode;
      if (spec.kind === "secret")
        input = (
          <SecretInput
            ref={field.ref}
            value={text}
            onChange={field.onChange}
            onBlur={field.onBlur}
            invalid={Boolean(error)}
            placeholder={spec.placeholder}
            autoComplete="new-password"
          />
        );
      else if (spec.kind === "textarea")
        input = (
          <Textarea
            ref={field.ref}
            value={text}
            onChange={field.onChange}
            onBlur={field.onBlur}
            placeholder={spec.placeholder}
          />
        );
      else if (spec.kind === "select")
        input = (
          <OptionSelect
            label={spec.label}
            options={spec.options ?? []}
            value={text}
            onChange={field.onChange}
            invalid={Boolean(error)}
            disabledReason={
              spec.createOnly ? "Can't be changed after the connection is created." : undefined
            }
          />
        );
      else
        input = (
          <Input
            ref={field.ref}
            type={spec.kind === "number" ? "number" : "text"}
            mono={spec.mono}
            value={text}
            onChange={field.onChange}
            onBlur={() => {
              if (spec.normalize) field.onChange(spec.normalize(text));
              field.onBlur();
            }}
            invalid={Boolean(error)}
            placeholder={spec.placeholder}
          />
        );
      return (
        <Field
          label={spec.label}
          description={spec.description}
          optional={spec.optional}
          error={error}
        >
          {input}
        </Field>
      );
    }}
  />
);

const pickStored = (credentials: unknown, keys: readonly string[]) => {
  const stored = (credentials ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    keys
      .filter((key) => stored[key] !== undefined && stored[key] !== null)
      .map((key) => [key, stored[key]])
  );
};

const credentialsDefaults = ({
  preset,
  method,
  connection,
  hasRotation,
  schedule,
  initialRotateAt
}: {
  preset: AppConnectionPreset;
  method: AppConnectionMethodPreset;
  connection: TAppConnection;
  hasRotation: boolean;
  schedule: unknown;
  initialRotateAt: unknown;
}): FieldValues => ({
  ...preset.values,
  app: preset.app,
  name: connection.name,
  description: connection.description ?? "",
  method: method.value,
  ...pickStored(
    connection.credentials,
    method.fields.map((spec) => spec.name).filter((name) => !name.includes("."))
  ),
  credentials: {
    ...method.credentials,
    ...pickStored(storedFormCredentials(method, connection.credentials), [
      ...Object.keys(method.credentials),
      ...method.fields
        .filter((spec) => spec.name.startsWith("credentials."))
        .map((spec) => spec.name.slice("credentials.".length))
    ])
  },
  ...("configuration" in connection &&
    connection.configuration && { configuration: connection.configuration }),
  ...(hasRotation && {
    isAutoRotationEnabled: connection.isAutoRotationEnabled ?? false,
    rotation: schedule,
    rotateAt: initialRotateAt
  })
});

const isGitHubAppGone = (connection: TAppConnection, method: AppConnectionMethodPreset) => {
  const stored = (connection.credentials as { gitHubAppId?: string | null } | undefined)
    ?.gitHubAppId;
  if (!stored) return false;
  return !method.fields
    .find((spec) => spec.name === "credentials.gitHubAppId")
    ?.options?.some((entry) => entry.value === stored);
};

/** Sends the person to the provider to reconnect, or returns why it can't. */
const startReconnect = ({
  connection,
  method,
  href,
  credentials,
  reconnect,
  gateway
}: {
  connection: TAppConnection;
  method: AppConnectionMethodPreset;
  href?: string;
  credentials: Record<string, unknown>;
  reconnect: ReconnectTarget;
  gateway: GatewayPickerValue | Record<string, never>;
}) => {
  if (isGitHubAppGone(connection, method))
    return "The GitHub App this connection was created with is no longer available, so it can't be reconnected.";
  if (!href) return method.redirect?.unconfigured;
  startConnectionRedirect(href, {
    app: connection.app,
    method: method.value,
    name: connection.name,
    description: connection.description,
    credentials,
    projectId: reconnect.projectId,
    returnTo: reconnect.returnTo,
    connectionId: connection.id,
    ...gateway
  });
  return undefined;
};

const submitLabel = ({
  redirect,
  federated,
  failed: hasFailed
}: {
  redirect: AppConnectionMethodPreset["redirect"];
  federated: boolean;
  failed: boolean;
}) => {
  if (redirect) return redirect.submitLabel.replace(/^Connect/, "Reconnect");
  if (!federated) return "Update credentials";
  return hasFailed ? "Retry verification" : "Verify connection";
};

type ReconnectTarget = { returnTo: string; projectId?: string; projectType?: ProjectType };

const CredentialsForm = ({
  connection,
  preset,
  method,
  reconnect,
  onClose
}: {
  connection: TAppConnection;
  preset: AppConnectionPreset;
  method: AppConnectionMethodPreset;
  reconnect: ReconnectTarget;
  onClose: () => void;
}) => {
  const integrations = useV4Adapter("integrations");
  const updateConnection = integrations.useUpdateConnection();
  const { data: options = [] } = integrations.useConnectionOptions(reconnect.projectType);
  const option = options.find((entry) => entry.app === connection.app) as
    | Record<string, unknown>
    | undefined;
  const formId = useId();
  const [failure, setFailure] = useState("");
  const [redirecting, setRedirecting] = useState(false);
  const initialGateway: GatewayPickerValue = {
    gatewayId: connection.gatewayId ?? null,
    gatewayPoolId: connection.gatewayPoolId ?? null
  };
  const [gateway, setGateway] = useState(initialGateway);
  const [gatewayError, setGatewayError] = useState<string>();
  const gatewayDirty =
    gateway.gatewayId !== initialGateway.gatewayId ||
    gateway.gatewayPoolId !== initialGateway.gatewayPoolId;
  const initialScopes = storedScopes(connection);
  const [scopes, setScopes] = useState(initialScopes);
  const scopesDirty = scopes.join() !== initialScopes.join();
  const rotation = useRotationConfirmation();
  const platformManaged = usePlatformManagedConfirmation();
  const hasRotation = Boolean(preset.values && "isAutoRotationEnabled" in preset.values);
  const hasPlatformManaged = method.fields.some(
    (spec) => spec.name === "isPlatformManagedCredentials"
  );
  const hasConfiguration = method.fields.some((spec) => spec.name.startsWith("configuration."));
  const schedule = {
    rotationInterval: connection.rotation?.rotationInterval ?? 30,
    rotateAtUtc: connection.rotation?.rotateAtUtc ?? { hours: 0, minutes: 0 }
  };
  const initialRotateAt = rotateAtLocal(schedule.rotateAtUtc);
  const federated = isFederatedAppConnection(connection);
  const fields = method.fields
    .filter((spec) => spec.name !== "credentials.gitHubAppId")
    .map((spec) =>
      spec.name === "rotateAt" ? { ...spec, options: rotateAtOptions(initialRotateAt) } : spec
    );
  const form = useForm<FieldValues>({
    resolver: zodResolver(preset.schema),
    defaultValues: credentialsDefaults({
      preset,
      method,
      connection,
      hasRotation,
      schedule,
      initialRotateAt
    })
  });
  const values = useWatch({ control: form.control });
  const gatewayVisible = CONNECTION_GATEWAYS[connection.app]?.visible;
  const gatewayShown = gatewayVisible?.(values) ?? true;
  const gatewaySupport = useGatewaySupport(connection.app, gatewayShown);
  const { redirect } = method;
  const redirectHref = redirect?.href({ values, option });
  const pending = form.formState.isSubmitting || redirecting;
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: form.formState.isDirty || gatewayDirty || scopesDirty,
    onDiscard: onClose
  });
  const submit = form.handleSubmit(async (submitted) => {
    setFailure("");
    if (gatewayMissing(gatewaySupport, gateway)) {
      setGatewayError(GATEWAY_REQUIRED);
      return;
    }
    let gatewayValues: GatewayPickerValue | Record<string, never> = {};
    if (gatewaySupport) gatewayValues = gateway;
    else if (!gatewayShown) gatewayValues = NO_GATEWAY;
    if (redirect) {
      const reconnectFailure = startReconnect({
        connection,
        method,
        href: redirect.href({ values: submitted, option }),
        credentials: submitted.credentials ?? {},
        reconnect,
        gateway: gatewayValues
      });
      if (reconnectFailure) setFailure(reconnectFailure);
      else setRedirecting(true);
      return;
    }
    if (
      hasRotation &&
      submitted.isAutoRotationEnabled &&
      !connection.isAutoRotationEnabled &&
      !(await rotation.confirm())
    )
      return;
    if (submitted.isPlatformManagedCredentials && !(await platformManaged.confirm())) return;
    try {
      await updateConnection.mutateAsync({
        connectionId: connection.id,
        app: connection.app,
        credentials: {
          ...credentialsPayload(method, submitted.credentials),
          ...scopesPayload(scopes)
        } as TAppConnection["credentials"],
        ...gatewayValues,
        ...(hasRotation && {
          isAutoRotationEnabled: submitted.isAutoRotationEnabled,
          rotation: submitted.rotation
        }),
        ...(hasPlatformManaged && {
          isPlatformManagedCredentials: submitted.isPlatformManagedCredentials
        }),
        ...(hasConfiguration && { configuration: submitted.configuration })
      } as TUpdateAppConnectionDTO);
      saved(federated ? `${connection.name} verified` : `${connection.name} credentials updated`);
      onClose();
    } catch (error) {
      setFailure(errorMessage(error) ?? "Couldn't update these credentials. Try again.");
    }
  });
  return (
    <>
      <Sheet open onOpenChange={(next) => !next && requestDiscard()}>
        <SheetContent size="md" pending={pending}>
          <SheetHeader>
            <SheetTitle>
              <ProviderLabel kind="app-connection" value={connection.app}>
                Edit {connection.name} credentials
              </ProviderLabel>
            </SheetTitle>
            <SheetDescription>{method.label}</SheetDescription>
          </SheetHeader>
          <SheetBody>
            <form id={formId} noValidate onSubmit={submit}>
              <FieldSet disabled={pending}>
                {fields
                  .filter((spec) => spec.visible?.(values) ?? true)
                  .map((spec) => (
                    <CredentialField key={spec.name} control={form.control} spec={spec} />
                  ))}
                {federated && (
                  <FederatedSetup connection={connection} editedCredentials={values.credentials} />
                )}
                <ConnectionExtras
                  app={connection.app}
                  scopes={scopes}
                  onScopesChange={setScopes}
                  gateway={
                    gatewaySupport && {
                      support: gatewaySupport,
                      value: gateway,
                      error: gatewayError,
                      onChange: (next) => {
                        setGateway(next);
                        setGatewayError(undefined);
                      }
                    }
                  }
                  pending={pending}
                />
                {redirect && !redirectHref && !failure && (
                  <Alert>
                    <AlertDescription>{redirect.unconfigured}</AlertDescription>
                  </Alert>
                )}
                {failure && (
                  <Alert variant="destructive">
                    <AlertDescription>{failure}</AlertDescription>
                  </Alert>
                )}
              </FieldSet>
            </form>
          </SheetBody>
          <SheetFooter>
            <Button variant="primary" type="submit" form={formId} loading={pending}>
              {submitLabel({ redirect, federated, failed: Boolean(failure) })}
            </Button>
            <Button
              variant="outline"
              onClick={requestDiscard}
              disabledReason={pending ? "Wait for the credentials to update" : undefined}
            >
              Cancel
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog
        {...discardDialogProps}
        description="Your changes to these credentials will be lost."
      />
      {rotation.dialog}
      {platformManaged.dialog}
    </>
  );
};

const credentialValue = (value: unknown) => {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  return String(value);
};

const ViewCredentialsSheet = ({
  connection,
  onClose
}: {
  connection: TAppConnection;
  onClose: () => void;
}) => {
  const labels = new Map(
    (methodPreset(connection)?.fields ?? []).map((spec) => [
      spec.name.replace(/^credentials\./, ""),
      spec.label
    ])
  );
  const entries = Object.entries((connection.credentials ?? {}) as Record<string, unknown>).filter(
    ([, value]) => value !== undefined && value !== null && value !== ""
  );
  return (
    <Sheet open onOpenChange={(next) => !next && onClose()}>
      <SheetContent size="md">
        <SheetHeader>
          <SheetTitle>
            <ProviderLabel kind="app-connection" value={connection.app}>
              {connection.name} credentials
            </ProviderLabel>
          </SheetTitle>
          <SheetDescription>{methodName(connection)}</SheetDescription>
        </SheetHeader>
        <SheetBody>
          <Stack gap={16}>
            <Alert tone="info" title="Platform managed credentials">
              Infisical manages these credentials, so they can&apos;t be edited or shown in full.
            </Alert>
            {entries.length > 0 && (
              <DataList
                variant="props"
                items={entries.map(([key, value]) => [
                  labels.get(key) ?? key,
                  <Code key={key}>{credentialValue(value)}</Code>
                ])}
              />
            )}
          </Stack>
        </SheetBody>
        <SheetFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
};

/**
 * Edit credentials for a preset method, reconnect through the provider for a redirect method, or
 * view them when Infisical manages them. A reconnect returns to returnTo through the v4 callback.
 */
export const ConnectionCredentialsSheet = ({
  connection,
  onClose,
  ...reconnect
}: ReconnectTarget & {
  connection: TAppConnection;
  onClose: () => void;
}) => {
  const { preset, loading } = useConnectionPreset(
    connection.isPlatformManagedCredentials ? undefined : connection.app,
    connection.projectId,
    connection.project?.type ?? reconnect.projectType
  );
  if (connection.isPlatformManagedCredentials)
    return <ViewCredentialsSheet connection={connection} onClose={onClose} />;
  const method = preset?.methods.find((entry) => entry.value === connection.method);
  if (loading || !preset || !method || credentialsBlock(connection)) return null;
  return (
    <CredentialsForm
      connection={connection}
      preset={preset}
      method={method}
      reconnect={reconnect}
      onClose={onClose}
    />
  );
};

export const DeleteConnectionDialog = ({
  connection,
  onClose
}: {
  connection: TAppConnection;
  onClose: () => void;
}) => {
  const deleteConnection = useV4Adapter("integrations").useDeleteConnection();
  const [pending, setPending] = useState(false);
  return (
    <AlertDialog open onOpenChange={(next) => !next && onClose()}>
      <AlertDialogContent tone="danger" confirmText="delete" pending={pending}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {connection.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Anything that uses this connection stops working. You can&apos;t undo this.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {connection.isPlatformManagedCredentials && (
          <Alert tone="warn" title="Platform managed credentials">
            Infisical manages this connection&apos;s credentials, so deleting it may remove your
            only access to the connected resource.
          </Alert>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={async (event) => {
              event.preventDefault();
              setPending(true);
              try {
                await deleteConnection.mutateAsync({
                  connectionId: connection.id,
                  app: connection.app
                });
                saved(`${connection.name} deleted`);
                onClose();
              } catch (error) {
                failed("Couldn't delete this connection", error);
              } finally {
                setPending(false);
              }
            }}
          >
            Delete connection
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
