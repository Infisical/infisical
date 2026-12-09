import * as React from "react";
import {
  Controller,
  type FieldValues,
  get,
  useForm,
  type UseFormReturn,
  useWatch
} from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Alert, AlertDescription } from "@infisical/cipher/ui/alert";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field, FieldSet } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { SecretInput } from "@infisical/cipher/ui/secret-input";
import { type SelectOption } from "@infisical/cipher/ui/select";
import { Switch } from "@infisical/cipher/ui/switch";
import { Textarea } from "@infisical/cipher/ui/textarea";
import type { ZodType } from "zod";

import { OptionSelect } from "./option-select";

export type AppConnectionFieldPreset = {
  /** Dotted path into the form values, for example credentials.accessKeyId. */
  name: string;
  label: string;
  kind?: "text" | "secret" | "number" | "textarea" | "switch" | "select";
  placeholder?: string;
  description?: string;
  optional?: boolean;
  mono?: boolean;
  options?: readonly SelectOption[];
  /** Show the field only while this returns true for the current values. */
  visible?: (values: FieldValues) => boolean;
  /** A choice the server fixes when it creates the connection: left out of edit mode, locked in Edit credentials. */
  createOnly?: boolean;
  /** Rewrites a typed value when the field loses focus, as main does for some inputs. */
  normalize?: (value: string) => string;
};

export type AppConnectionRedirectPreset = {
  /** Submit label while this method is the only one, for example Connect to GitHub. */
  submitLabel: string;
  /** Provider URL without the state, or undefined while the server has no app configured. */
  href: (input: { values: FieldValues; option?: Record<string, unknown> }) => string | undefined;
  /** Shown instead of redirecting while href is undefined. */
  unconfigured: string;
  /** Why the provider's callback can't complete the connection, checked before credentials. */
  refuse?: (callback: Record<string, string | undefined>) => string | undefined;
  /** Builds the create credentials from the provider's callback parameters and the stored ones. */
  credentials: (input: {
    callback: Record<string, string | undefined>;
    stored: Record<string, unknown>;
  }) => Record<string, unknown>;
};

export type AppConnectionMethodPreset = {
  value: string;
  label: string;
  description?: string;
  credentials: Record<string, unknown>;
  fields: readonly AppConnectionFieldPreset[];
  /** The method sends the person to the provider instead of taking credentials. */
  redirect?: AppConnectionRedirectPreset;
  /** Turns the form's credentials into what the API takes, when the two differ. */
  toPayload?: (credentials: Record<string, unknown>) => Record<string, unknown>;
  /** Turns stored credentials back into the form's, the inverse of toPayload. */
  fromStored?: (credentials: Record<string, unknown>) => Record<string, unknown>;
};

export type AppConnectionPreset = {
  app: string;
  /** Display name of the app, for example AWS. */
  name: string;
  methods: readonly AppConnectionMethodPreset[];
  /** The app's create schema from the shared data layer; the form never validates on its own. */
  schema: ZodType;
  /** Extra root values the schema expects, for example gatewayId: null. */
  values?: Record<string, unknown>;
  /** Label of the method select when the app names it differently, for example Token type. */
  methodLabel?: string;
};

export type AppConnectionFormValues = FieldValues & { app: string; method: string; name: string };

export type AppConnectionRedirect = {
  /** The calling flow's v4 href. The callback returns here with connectionId and connectionName. */
  returnTo: string;
  projectId?: string;
  /** The app's connection option from the server, for example the GitHub App slug. */
  option?: Record<string, unknown>;
  /** Stores the pending record with a fresh state and sends the person to href. */
  start: (href: string, pending: Omit<PendingConnectionRedirect, "state">) => void;
};

export type PendingConnectionRedirect = {
  state: string;
  app: string;
  method: string;
  name: string;
  description?: string | null;
  credentials: Record<string, unknown>;
  projectId?: string;
  returnTo: string;
};

const usableMethods = (preset: AppConnectionPreset, redirect?: AppConnectionRedirect) =>
  redirect ? preset.methods : preset.methods.filter((entry) => !entry.redirect);

export type AppConnectionFormProps = {
  id: string;
  preset: AppConnectionPreset;
  /** Needed for redirect methods, which are left out without it. */
  redirect?: AppConnectionRedirect;
  onSubmit: (values: AppConnectionFormValues) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
  /** Called with the selected method's submit label: its redirect submitLabel, or Create connection. */
  onSubmitLabelChange?: (label: string) => void;
  /** Called when the person picks another method. */
  onMethodChange?: (method: string) => void;
  /** Whether the app's gateway field shows for the current values; changes go to onGatewayVisibleChange. */
  gatewayVisible?: (values: FieldValues) => boolean;
  onGatewayVisibleChange?: (visible: boolean) => void;
  /**
   * Edits the credentials of a stored connection. The method is fixed and only its fields show;
   * values are the stored root values, such as name, description and credentials.
   */
  edit?: { method: string; values: Record<string, unknown> };
  /** Root values to start from instead of the first method's, such as a form resumed after a redirect. */
  initialValues?: Record<string, unknown>;
  /** Reads the current values, for a flow that leaves the page mid-form and resumes it later. */
  handleRef?: React.Ref<AppConnectionFormHandle>;
};

export type AppConnectionFormHandle = Pick<UseFormReturn<FieldValues>, "getValues" | "setValue">;

const storedKeys = (stored: unknown, keys: readonly string[]) => {
  const record = (stored ?? {}) as Record<string, unknown>;
  return Object.fromEntries(
    keys
      .filter((key) => record[key] !== undefined && record[key] !== null)
      .map((key) => [key, record[key]])
  );
};

export const storedFormCredentials = (
  method: AppConnectionMethodPreset,
  stored: unknown
): Record<string, unknown> =>
  method.fromStored
    ? method.fromStored((stored ?? {}) as Record<string, unknown>)
    : (stored as Record<string, unknown>);

export const credentialsPayload = (
  method: AppConnectionMethodPreset,
  credentials: Record<string, unknown> = {}
) => (method.toPayload ? method.toPayload(credentials) : credentials);

const editDefaults = (method: AppConnectionMethodPreset, values: Record<string, unknown>) => ({
  ...storedKeys(values, [
    "name",
    "description",
    ...method.fields.map((spec) => spec.name).filter((name) => !name.includes("."))
  ]),
  credentials: {
    ...method.credentials,
    ...storedKeys(storedFormCredentials(method, values.credentials), [
      ...Object.keys(method.credentials),
      ...method.fields
        .filter((spec) => spec.name.startsWith("credentials."))
        .map((spec) => spec.name.slice("credentials.".length))
    ])
  }
});

export function AppConnectionForm({
  id,
  preset,
  redirect,
  onSubmit,
  onDirtyChange,
  onPendingChange,
  onSubmitLabelChange,
  onMethodChange,
  gatewayVisible,
  onGatewayVisibleChange,
  edit,
  initialValues,
  handleRef
}: AppConnectionFormProps) {
  const editing = edit && preset.methods.find((entry) => entry.value === edit.method);
  const methods = editing ? [editing] : usableMethods(preset, redirect);
  const [first] = methods;
  const form = useForm<FieldValues>({
    resolver: zodResolver(preset.schema),
    defaultValues: {
      ...preset.values,
      app: preset.app,
      name: "",
      description: "",
      method: first.value,
      credentials: first.credentials,
      ...initialValues,
      ...(editing && edit ? editDefaults(editing, edit.values) : {})
    }
  });
  React.useImperativeHandle(
    handleRef,
    () => ({ getValues: form.getValues, setValue: form.setValue }),
    [form]
  );
  const { control, formState } = form;
  const values = useWatch({ control });
  const method = methods.find((entry) => entry.value === values.method) ?? first;
  const redirectHref = method.redirect?.href({ values, option: redirect?.option });
  const [failure, setFailure] = React.useState("");
  const [redirecting, setRedirecting] = React.useState(false);
  const pending = formState.isSubmitting || redirecting;
  React.useEffect(() => onDirtyChange?.(formState.isDirty), [formState.isDirty, onDirtyChange]);
  let submitLabel = method.redirect?.submitLabel ?? "Create connection";
  if (editing)
    submitLabel = method.redirect
      ? method.redirect.submitLabel.replace(/^Connect/, "Reconnect")
      : "Update credentials";
  React.useEffect(() => onSubmitLabelChange?.(submitLabel), [submitLabel, onSubmitLabelChange]);
  React.useEffect(() => onPendingChange?.(pending), [pending, onPendingChange]);
  React.useEffect(() => {
    if (!gatewayVisible || !onGatewayVisibleChange) return undefined;
    const subscription = form.watch((next) => onGatewayVisibleChange(gatewayVisible(next)));
    return () => subscription.unsubscribe();
  }, [form, gatewayVisible, onGatewayVisibleChange]);
  const submit = form.handleSubmit(async (submitted) => {
    setFailure("");
    if (method.redirect) {
      const href = method.redirect.href({ values: submitted, option: redirect?.option });
      if (!redirect || !href) {
        setFailure(method.redirect.unconfigured);
        return;
      }
      setRedirecting(true);
      redirect.start(href, {
        app: preset.app,
        method: method.value,
        name: submitted.name,
        description: submitted.description,
        credentials: submitted.credentials ?? {},
        projectId: redirect.projectId,
        returnTo: redirect.returnTo
      });
      return;
    }
    try {
      await onSubmit({
        ...(submitted as AppConnectionFormValues),
        credentials: credentialsPayload(method, submitted.credentials)
      });
    } catch (cause) {
      if (cause instanceof Error && cause.message) setFailure(cause.message);
      else if (editing) setFailure("Couldn't update these credentials. Try again.");
      else
        setFailure(
          `Could not create this ${preset.name} connection. Check the details and try again.`
        );
    }
  });
  const renderField = (spec: AppConnectionFieldPreset) => (
    <Controller
      key={`${method.value}:${spec.name}`}
      control={control}
      name={spec.name}
      render={({ field }) => {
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
  return (
    <form id={id} noValidate data-slot="app-connection-form" onSubmit={submit}>
      <FieldSet disabled={pending}>
        {!editing &&
          renderField({
            name: "name",
            label: "Name",
            placeholder: `my-${preset.app}-connection`,
            description: "Lowercase letters, numbers and dashes."
          })}
        {methods.length > 1 && (
          <Controller
            control={control}
            name="method"
            render={({ field }) => (
              <Field label={preset.methodLabel ?? "Method"} description={method.description}>
                <Combobox
                  label={preset.methodLabel ?? "Method"}
                  options={methods.map((entry) => ({
                    value: entry.value,
                    label: entry.label
                  }))}
                  value={field.value}
                  onValueChange={(next) => {
                    field.onChange(next);
                    const chosen = methods.find((entry) => entry.value === next);
                    form.setValue("credentials", chosen?.credentials ?? {}, { shouldDirty: true });
                    form.clearErrors("credentials");
                    onMethodChange?.(next);
                  }}
                />
              </Field>
            )}
          />
        )}
        {method.fields
          .filter((spec) => !(editing && spec.createOnly) && (spec.visible?.(values) ?? true))
          .map(renderField)}
        {!editing &&
          renderField({
            name: "description",
            label: "Description",
            kind: "textarea",
            optional: true,
            placeholder: "What this connection is used for"
          })}
        {method.redirect && !redirectHref && !failure && (
          <Alert>
            <AlertDescription>{method.redirect.unconfigured}</AlertDescription>
          </Alert>
        )}
        {failure && (
          <Alert variant="destructive">
            <AlertDescription>{failure}</AlertDescription>
          </Alert>
        )}
      </FieldSet>
    </form>
  );
}
AppConnectionForm.displayName = "AppConnectionForm";
