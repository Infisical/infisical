import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Controller,
  type FieldValues,
  FormProvider,
  type Resolver,
  useForm,
  type UseFormReturn,
  useFormContext
} from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { TilePicker } from "@infisical/cipher/patterns/tile-picker";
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
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { DocumentationLink } from "@infisical/cipher/ui/documentation-link";
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field, FieldDescription } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Heading } from "@infisical/cipher/ui/text";

import { getDynamicSecretProviderRuntimeMetadata } from "@app/components/dynamic-secrets/DynamicSecretProviderForm/runtimeMetadata";
import {
  ProjectPermissionDynamicSecretActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { DynamicSecretProviders } from "@app/hooks/api/dynamicSecret/types";
import { PickerBackTitle } from "@app/pages/v4/components/picker-back-title";
import { ProviderLabel } from "@app/pages/v4/components/provider-label";

import { errorMessage } from "../../../../access/toast";
import { ProviderIcon } from "../../../../components/provider-icon";
import type { Resource } from "../../secrets-model";
import { useCreateBlock, useManagedBlock } from "../row-actions/permissions";
import { useLastDefined } from "../use-last-defined";
import { ProviderFormItems } from "./dynamic-secret/fields";
import { dynamicSecretDocsSlug, dynamicSecretFlowProviders } from "./dynamic-secret/registry";
import type {
  DynamicSecretEditContext,
  DynamicSecretFlowContext,
  DynamicSecretFlowProvider
} from "./dynamic-secret/types";
import { DYNAMIC_SECRET_DESCRIPTIONS } from "./provider-descriptions";

export type DynamicSecretResource = Extract<Resource, { kind: "dynamic" }>;

export type DynamicSecretFlowProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: string;
  environments: readonly { value: string; label: string }[];
  environment?: string;
  secretPath: string;
  onCreate: (resources: DynamicSecretResource[]) => boolean;
};

const FORM_ID = "dynamic-secret-flow-form";
const EDIT_FORM_ID = "dynamic-secret-edit-form";
const providerResolver = (
  current: () => { schema: DynamicSecretFlowProvider["schema"] } | undefined
): Resolver<FieldValues> =>
  ((values, resolverContext, options) => {
    const definition = current();
    return definition
      ? zodResolver(definition.schema)(values, resolverContext, options)
      : { values, errors: {} };
  }) as Resolver<FieldValues>;

function DynamicSecretFormSections({
  mode,
  definition,
  context,
  dynamicSecretId,
  setSubmitState
}: {
  mode: "create" | "edit";
  definition: DynamicSecretFlowProvider;
  context: DynamicSecretFlowContext;
  dynamicSecretId?: string;
  setSubmitState: (state: { isDisabled?: boolean; isPending?: boolean }) => void;
}) {
  const { control } = useFormContext<FieldValues>();
  const modeDefinition = mode === "create" ? definition : definition.edit;
  const { commonFields } = modeDefinition;
  const fields = mode === "create" ? definition.fields : undefined;
  const Renderer = modeDefinition.Renderer ?? definition.Renderer;
  const ttlCount =
    Number(commonFields?.defaultTTL?.isVisible !== false) +
    Number(commonFields?.maxTTL?.isVisible !== false);
  let nameSpan = "col-span-3";
  if (ttlCount === 1) nameSpan = "col-span-4";
  if (ttlCount === 0) nameSpan = "col-span-5";

  return (
    <Stack gap={24}>
      <Stack gap={16} aria-label="Dynamic secret details">
        <div className="grid grid-cols-5 gap-3">
          {commonFields?.name?.isVisible !== false && (
            <Controller
              control={control}
              name="name"
              render={({ field, fieldState: { error } }) => (
                <Field
                  wide
                  className={nameSpan}
                  label={commonFields?.name?.label ?? "Secret Name"}
                  description={commonFields?.name?.description}
                  error={error?.message}
                >
                  <Input
                    {...field}
                    value={typeof field.value === "string" ? field.value : ""}
                    placeholder="dynamic-secret"
                    disabled={commonFields?.name?.isDisabled}
                  />
                </Field>
              )}
            />
          )}
          {commonFields?.defaultTTL?.isVisible !== false && (
            <Controller
              control={control}
              name="defaultTTL"
              render={({ field, fieldState: { error } }) => (
                <Field
                  wide
                  label={commonFields?.defaultTTL?.label ?? "Default TTL"}
                  description={commonFields?.defaultTTL?.description}
                  error={error?.message}
                >
                  <Input
                    {...field}
                    value={typeof field.value === "string" ? field.value : ""}
                    disabled={commonFields?.defaultTTL?.isDisabled}
                  />
                </Field>
              )}
            />
          )}
          {commonFields?.maxTTL?.isVisible !== false && (
            <Controller
              control={control}
              name="maxTTL"
              render={({ field, fieldState: { error } }) => (
                <Field
                  wide
                  label={commonFields?.maxTTL?.label ?? "Max TTL"}
                  description={commonFields?.maxTTL?.description}
                  error={error?.message}
                >
                  <Input
                    {...field}
                    value={typeof field.value === "string" ? field.value : ""}
                    disabled={commonFields?.maxTTL?.isDisabled}
                  />
                </Field>
              )}
            />
          )}
        </div>
        {commonFields?.ttlDescription && ttlCount > 0 && (
          <FieldDescription>{commonFields.ttlDescription}</FieldDescription>
        )}
        {mode === "create" &&
          !context.isSingleEnvironmentMode &&
          commonFields?.environment?.isVisible !== false && (
            <Controller
              control={control}
              name="environment"
              render={({ field, fieldState: { error } }) => (
                <Field
                  wide
                  label={commonFields?.environment?.label ?? "Environment"}
                  description={commonFields?.environment?.description}
                  error={error?.message}
                >
                  <Combobox
                    label="Environment"
                    options={context.environments.map((item) => ({
                      value: item.slug,
                      label: item.name
                    }))}
                    value={(field.value as { slug?: string } | undefined)?.slug ?? ""}
                    placeholder="Select the environment to create the secret in..."
                    disabled={commonFields?.environment?.isDisabled}
                    invalid={Boolean(error)}
                    onChange={(slug) => {
                      const match = context.environments.find((item) => item.slug === slug);
                      field.onChange(match ? { name: match.name, slug: match.slug } : undefined);
                    }}
                  />
                </Field>
              )}
            />
          )}
      </Stack>
      <Stack gap={16}>
        {commonFields?.configurationHeading !== false && (
          <Heading level={3} size="subsection">
            {commonFields?.configurationHeading ?? "Configuration"}
          </Heading>
        )}
        {fields && <ProviderFormItems items={fields} />}
        {Renderer && (
          <Renderer
            mode={mode}
            context={context}
            dynamicSecretId={dynamicSecretId}
            setSubmitState={setSubmitState}
          />
        )}
      </Stack>
    </Stack>
  );
}

export function DynamicSecretFlow({
  open,
  onOpenChange,
  project,
  environments,
  environment,
  secretPath,
  onCreate
}: DynamicSecretFlowProps) {
  const [provider, setProvider] = useState<DynamicSecretProviders>();
  const [discardAction, setDiscardAction] = useState<"back" | "close" | null>(null);
  const [submitState, setSubmitState] = useState({ isDisabled: false, isPending: false });
  const [sshSetupOpen, setSshSetupOpen] = useState(false);
  const definition = dynamicSecretFlowProviders.find((item) => item.provider === provider);
  const definitionRef = useRef(definition);
  const sheetRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    definitionRef.current = definition;
  });

  const context = useMemo<DynamicSecretFlowContext>(() => {
    const projectEnvironments = environments
      .filter((item) => !environment || item.value === environment)
      .map((item) => ({ id: item.value, name: item.label, slug: item.value }));
    return {
      projectSlug: project,
      secretPath,
      environments: projectEnvironments,
      isSingleEnvironmentMode: Boolean(environment)
    };
  }, [environment, environments, project, secretPath]);

  const form = useForm<FieldValues>({
    resolver: providerResolver(() => definitionRef.current),
    shouldFocusError: true
  });
  const { isDirty } = form.formState;
  const createBlock = useCreateBlock(
    project,
    ProjectPermissionSub.DynamicSecrets,
    ProjectPermissionDynamicSecretActions.CreateRootCredential,
    context.environments.map((item) => item.slug),
    secretPath,
    "create dynamic secrets here"
  );

  const providerItems = dynamicSecretFlowProviders.map((item) => {
    const { providerFamily, logoFileName } = getDynamicSecretProviderRuntimeMetadata(
      item.provider
    ).presentation;
    return {
      value: item.provider,
      title: item.label,
      description: DYNAMIC_SECRET_DESCRIPTIONS[item.provider],
      eyebrow: providerFamily,
      icon: logoFileName ? undefined : ("key" as const),
      media: logoFileName && <ProviderIcon icon={logoFileName} alt="" size="fill" />,
      keywords: [item.provider]
    };
  });

  const scrollToTop = () => {
    sheetRef.current?.querySelector("[data-slot=sheet-scroll]")?.scrollTo({ top: 0 });
  };
  const selectProvider = (next: DynamicSecretProviders) => {
    const selected = dynamicSecretFlowProviders.find((item) => item.provider === next);
    if (!selected) return;
    scrollToTop();
    definitionRef.current = selected;
    form.reset(selected.getDefaultValues(context));
    setSubmitState({ isDisabled: false, isPending: false });
    setProvider(next);
    window.setTimeout(() => form.reset(form.getValues()), 0);
  };
  const back = () => {
    scrollToTop();
    setProvider(undefined);
    form.reset({});
  };
  const close = () => {
    setProvider(undefined);
    setSshSetupOpen(false);
    form.reset({});
    onOpenChange(false);
  };
  const requestBack = () => (isDirty ? setDiscardAction("back") : back());
  const requestClose = () => (isDirty ? setDiscardAction("close") : close());

  const submit = form.handleSubmit((values) => {
    if (!definition) return;
    const payload = definition.toPayload(values, context);
    const payloads = Array.isArray(payload) ? payload : [payload];
    const now = new Date().toISOString();
    const created = onCreate(
      payloads.map((item) => ({
        kind: "dynamic",
        id: `${project}:${item.environmentSlug}:${item.path}:dynamic:${item.name}`,
        project,
        environment: item.environmentSlug,
        path: item.path,
        name: item.name,
        provider: definition.label,
        providerType: definition.provider,
        defaultTTL: item.defaultTTL,
        maxTTL: item.maxTTL || undefined,
        config: {
          type: definition.provider,
          inputs: item.provider.inputs,
          usernameTemplate: item.usernameTemplate,
          metadata: item.metadata
        },
        createdAt: now,
        updatedAt: now
      }))
    );
    if (!created) return;
    if (definition.provider === DynamicSecretProviders.Ssh) {
      setSshSetupOpen(true);
      return;
    }
    close();
  });

  const isPending = form.formState.isSubmitting || submitState.isPending;

  return (
    <>
      <Sheet open={open} onOpenChange={(next) => !next && requestClose()}>
        <SheetContent ref={sheetRef} className="w-full data-[side=right]:sm:max-w-3xl">
          {!definition && (
            <SheetHeader>
              <SheetTitle>Choose a dynamic secret provider</SheetTitle>
              <SheetDescription>
                Pick the system Infisical issues short-lived credentials for.
              </SheetDescription>
            </SheetHeader>
          )}
          {!definition && (
            <SheetBody>
              <TilePicker
                items={providerItems}
                mediaStyle="logo"
                onSelect={(next) => selectProvider(next as DynamicSecretProviders)}
                searchLabel="Search dynamic secret providers"
                searchPlaceholder="Search providers, such as SQL, AWS, MongoDB..."
                noun="providers"
              />
            </SheetBody>
          )}
          {definition && (
            <SheetHeader>
              <PickerBackTitle
                label="Choose another provider"
                disabledReason={isPending ? "Wait for the dynamic secret to be created" : undefined}
                onBack={requestBack}
              >
                <SheetTitle
                  badges={
                    <DocumentationLink
                      href={`https://infisical.com/docs/documentation/platform/dynamic-secrets/${dynamicSecretDocsSlug(definition.provider)}`}
                      subject={`${definition.label} dynamic secrets`}
                    />
                  }
                >
                  <ProviderLabel
                    provider={{
                      name: definition.label,
                      image: getDynamicSecretProviderRuntimeMetadata(definition.provider)
                        .presentation.logoFileName
                    }}
                  >
                    Add {definition.label} Dynamic Secret
                  </ProviderLabel>
                </SheetTitle>
              </PickerBackTitle>
              <SheetDescription>
                {definition.provider === DynamicSecretProviders.OAuth2
                  ? "Each lease gets an access token. A token that acts as a user stays valid until it expires, even after the lease ends."
                  : "Each lease gets its own credentials, revoked when its TTL ends."}
              </SheetDescription>
            </SheetHeader>
          )}
          {definition && (
            <SheetBody>
              <FormProvider {...form}>
                <form id={FORM_ID} onSubmit={submit} autoComplete="off" noValidate>
                  <DynamicSecretFormSections
                    mode="create"
                    definition={definition}
                    context={context}
                    setSubmitState={(state) =>
                      setSubmitState((current) => ({ ...current, ...state }))
                    }
                  />
                </form>
              </FormProvider>
            </SheetBody>
          )}
          {definition && (
            <SheetFooter>
              <Inline gap={8} justify="end">
                <Button
                  type="button"
                  variant="ghost"
                  onClick={requestClose}
                  disabledReason={
                    isPending ? "Wait for the dynamic secret to be created" : undefined
                  }
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  form={FORM_ID}
                  loading={isPending}
                  disabledReason={
                    createBlock ??
                    (submitState.isDisabled ? "Complete the required fields first" : undefined)
                  }
                >
                  {definition.submitLabel}
                </Button>
              </Inline>
            </SheetFooter>
          )}
        </SheetContent>
      </Sheet>
      <AlertDialog
        open={discardAction !== null}
        onOpenChange={(next) => !next && setDiscardAction(null)}
      >
        <AlertDialogContent tone="danger" icon="alert">
          <AlertDialogHeader>
            <AlertDialogTitle>Discard Dynamic Secret Setup?</AlertDialogTitle>
            <AlertDialogDescription>
              Your progress configuring this dynamic secret will be lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                const action = discardAction;
                setDiscardAction(null);
                if (action === "back") back();
                else close();
              }}
            >
              Discard
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Dialog open={sshSetupOpen} onOpenChange={(next) => !next && close()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Certificate Authentication Setup</DialogTitle>
            <DialogDescription>
              Configure the target host to trust certificates from this dynamic secret.
            </DialogDescription>
          </DialogHeader>
          <Stack gap={16}>
            <Field
              wide
              label="Run this command on the target host:"
              description="No certificate authority exists in this local preview, so there is no setup command to copy."
            >
              <Input value="" readOnly disabled />
            </Field>
            <Field
              wide
              label="Or install the CA public key manually:"
              description="No certificate authority exists in this local preview, so there is no public key to copy."
            >
              <Input value="" readOnly disabled />
            </Field>
          </Stack>
          <DialogFooter>
            <Button type="button" onClick={close}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

type DynamicSecretConfig = NonNullable<DynamicSecretResource["config"]>;

const dynamicSecretDefinitionFor = (entry: DynamicSecretResource) => {
  const type = entry.config?.type ?? entry.providerType;
  return dynamicSecretFlowProviders.find((item) => item.provider === type);
};

const editContextFor = (
  entry: DynamicSecretResource,
  config: DynamicSecretConfig,
  definition: DynamicSecretFlowProvider
): DynamicSecretEditContext => ({
  projectSlug: entry.project,
  secretPath: entry.path,
  environment: entry.environment,
  dynamicSecret: {
    id: entry.id,
    name: entry.name,
    type: definition.provider,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    defaultTTL: entry.defaultTTL,
    maxTTL: entry.maxTTL,
    usernameTemplate: config.usernameTemplate,
    metadata: config.metadata ?? [],
    inputs: config.inputs
  }
});

function useEditFormDefaults(
  entry: DynamicSecretResource | undefined,
  definition: DynamicSecretFlowProvider | undefined,
  form: UseFormReturn<FieldValues>
) {
  const loadedKey = entry?.config && definition ? `${entry.id}:${definition.provider}` : undefined;
  const latestRef = useRef({ entry, definition });
  useLayoutEffect(() => {
    latestRef.current = { entry, definition };
  });
  const [loaded, setLoaded] = useState<
    { key: string; context: DynamicSecretEditContext } | { key: string; error: unknown }
  >();

  useEffect(() => {
    const { entry: latest, definition: latestDefinition } = latestRef.current;
    if (!loadedKey || !latest?.config || !latestDefinition) return undefined;
    const context = editContextFor(latest, latest.config, latestDefinition);
    try {
      form.reset(latestDefinition.edit.getDefaultValues(context));
    } catch (error) {
      setLoaded({ key: loadedKey, error });
      return undefined;
    }
    setLoaded({ key: loadedKey, context });
    const timer = window.setTimeout(() => form.reset(form.getValues()), 0);
    return () => window.clearTimeout(timer);
  }, [loadedKey, form]);

  const current = loaded?.key === loadedKey ? loaded : undefined;
  return {
    editContext: current && "context" in current ? current.context : undefined,
    defaultsError: current && "error" in current ? current.error : undefined
  };
}

export function DynamicSecretEditSheet({
  open,
  entry: openEntry,
  loadError,
  onClose,
  onSave
}: {
  open: boolean;
  entry?: DynamicSecretResource;
  loadError?: unknown;
  onClose: () => void;
  onSave: (entry: DynamicSecretResource, successMessage: string) => boolean;
}) {
  const lastEntry = useLastDefined(openEntry);
  const entry = open ? openEntry : lastEntry;
  const definition = entry && dynamicSecretDefinitionFor(entry);
  const definitionRef = useRef(definition?.edit);
  useLayoutEffect(() => {
    definitionRef.current = definition?.edit;
  });
  const [discardOpen, setDiscardOpen] = useState(false);
  const [submitState, setSubmitState] = useState({ isDisabled: false, isPending: false });
  const form = useForm<FieldValues>({
    resolver: providerResolver(() => definitionRef.current),
    shouldFocusError: true
  });
  const blockFor = useManagedBlock(entry?.project ?? "");
  const editBlock =
    entry &&
    blockFor(
      ProjectPermissionSub.DynamicSecrets,
      ProjectPermissionDynamicSecretActions.EditRootCredential,
      { environment: entry.environment, secretPath: entry.path },
      "edit this dynamic secret"
    );

  const { editContext, defaultsError } = useEditFormDefaults(entry, definition, form);
  const failure = loadError ?? defaultsError;
  const isReady = Boolean(editContext);

  const context = useMemo<DynamicSecretFlowContext | undefined>(
    () =>
      entry && {
        projectSlug: entry.project,
        secretPath: entry.path,
        environments: [{ id: entry.environment, name: entry.environment, slug: entry.environment }],
        isSingleEnvironmentMode: true
      },
    [entry]
  );

  let unavailable: string | undefined;
  if (failure) unavailable = "The dynamic secret didn't load";
  else if (entry && !definition) unavailable = "This provider can't be edited here";
  else if (!isReady) unavailable = "Wait for the dynamic secret to load";

  const requestClose = () => (form.formState.isDirty ? setDiscardOpen(true) : onClose());
  const submit = form.handleSubmit((values) => {
    if (!entry || !definition || !editContext || !isReady) return;
    const { data } = definition.edit.toPayload(values, editContext);
    const current = editContext.dynamicSecret.inputs;
    const saved = onSave(
      {
        ...entry,
        name: data.newName ?? entry.name,
        defaultTTL: data.defaultTTL ?? entry.defaultTTL,
        maxTTL: data.maxTTL ?? undefined,
        config: {
          type: definition.provider,
          inputs:
            data.inputs && typeof data.inputs === "object" && current && typeof current === "object"
              ? { ...current, ...data.inputs }
              : (data.inputs ?? current),
          usernameTemplate: data.usernameTemplate,
          metadata: data.metadata
        },
        updatedAt: new Date().toISOString()
      },
      definition.edit.successMessage
    );
    if (saved) onClose();
  });
  const isPending = form.formState.isSubmitting || submitState.isPending;

  let body: ReactNode;
  if (failure)
    body = (
      <EmptyState
        icon="alert"
        title="Couldn't load this dynamic secret"
        description={
          loadError
            ? errorMessage(loadError)
            : "Its saved configuration is missing fields this form needs."
        }
      />
    );
  else if (entry && !definition)
    body = (
      <EmptyState icon="alert" title={`${entry.provider} dynamic secrets can't be edited here`} />
    );
  else if (!isReady || !definition || !context)
    body = (
      <>
        <span role="status" className="sr-only">
          Loading dynamic secret
        </span>
        <Skeleton lines={6} height={32} />
      </>
    );
  else
    body = (
      <FormProvider {...form}>
        <form id={EDIT_FORM_ID} onSubmit={submit} autoComplete="off" noValidate>
          <DynamicSecretFormSections
            key={entry?.id}
            mode="edit"
            definition={definition}
            context={context}
            dynamicSecretId={entry?.id}
            setSubmitState={(state) => setSubmitState((current) => ({ ...current, ...state }))}
          />
        </form>
      </FormProvider>
    );

  return (
    <>
      <Sheet open={open} onOpenChange={(next) => !next && requestClose()}>
        <SheetContent className="w-full data-[side=right]:sm:max-w-3xl">
          <SheetHeader>
            <SheetTitle>Edit dynamic secret</SheetTitle>
          </SheetHeader>
          <SheetBody>{body}</SheetBody>
          <SheetFooter>
            <Inline gap={8} justify="end">
              <Button
                type="button"
                variant="ghost"
                onClick={requestClose}
                disabledReason={isPending ? "Wait for the save to finish" : undefined}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                form={EDIT_FORM_ID}
                loading={isPending}
                disabledReason={
                  editBlock ??
                  unavailable ??
                  (submitState.isDisabled ? "Complete the required fields first" : undefined)
                }
              >
                {definition?.edit.submitLabel ?? "Save"}
              </Button>
            </Inline>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <AlertDialog open={discardOpen} onOpenChange={setDiscardOpen}>
        <AlertDialogContent tone="danger" icon="alert">
          <AlertDialogHeader>
            <AlertDialogTitle>Discard dynamic secret changes?</AlertDialogTitle>
            <AlertDialogDescription>
              Your unsaved changes to this dynamic secret will be lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep editing</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setDiscardOpen(false);
                onClose();
              }}
            >
              Discard
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
