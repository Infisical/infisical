import { ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Controller, ControllerRenderProps, FormProvider, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { format } from "date-fns";
import { CheckIcon, CircleAlertIcon, CircleDashedIcon } from "lucide-react";
import { z } from "zod";

import { createNotification } from "@app/components/notifications";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldContent,
  FieldError,
  FieldLabel,
  Item,
  ItemContent
} from "@app/components/v3";
import { useProject } from "@app/context";
import {
  AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE,
  AGENT_VAULT_NO_CONTROL_CHARS_RE
} from "@app/helpers/agentVaultControlChars";
import { findTemplateForHostPattern } from "@app/helpers/agentVaultTemplates";
import {
  findVariableReferences,
  MAX_PERSONAL_VARIABLES,
  variableReferenceError
} from "@app/helpers/agentVaultVariables";
import {
  AgentVaultCredentialType,
  AgentVaultVariableReferenceField,
  AgentVaultVariableScope,
  TAgentVaultMemberProvidedField,
  useConnectAgentVaultPersonalOauth,
  useDeleteAgentVaultPersonalValues,
  useGetAgentVaultService,
  useListAgentVaultVariables,
  useSetAgentVaultPersonalValues
} from "@app/hooks/api/agentVault";
import { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { PersonalOAuthConnection } from "./PersonalOAuthConnection";
import { SecretInput } from "./service-sheet/CredentialFields";
import { hostPatternOf, oauthProviderHostOf, TServiceForm } from "./service-sheet/serviceSchema";
import {
  NO_MISSING_KEYS,
  NO_STORED_KEYS,
  ServiceVariablesContext
} from "./service-sheet/ServiceVariablesContext";
import { VariableKeyChips } from "./service-sheet/VariableChips";

// The fields reuse the service sheet's secret input, which names them as the sheet does: a token or a basic
// password is `secret`.
type TFormField = "secret" | "username";

const FORM_FIELD_OF: Record<TAgentVaultMemberProvidedField, TFormField> = {
  [AgentVaultVariableReferenceField.CredentialValue]: "secret",
  [AgentVaultVariableReferenceField.CredentialUsername]: "username"
};

// credential-value is a bearer token or a basic password.
const fieldLabel = (
  credentialType: AgentVaultCredentialType,
  field: TAgentVaultMemberProvidedField
) => {
  if (field === AgentVaultVariableReferenceField.CredentialUsername) return "Username";
  return credentialType === AgentVaultCredentialType.Basic ? "Password" : "Token";
};

const credentialNoun = (credentialType?: AgentVaultCredentialType) =>
  credentialType === AgentVaultCredentialType.Basic ? "username and password" : "token";

const SETUP_STATUS = {
  none: { label: "Not Set Up", variant: "neutral", Icon: CircleDashedIcon },
  incomplete: { label: "Incomplete", variant: "warning", Icon: CircleAlertIcon },
  saved: { label: "Saved", variant: "success", Icon: CheckIcon }
} as const;

// The API's limits: a username like the admin's, a token or password like theirs.
const MAX_USERNAME_LENGTH = 256;
const MAX_LENGTH = 8192;

type TFormData = { secret: string; username: string };

// A field with a saved value may be left blank, which keeps that value.
const buildSchema = (
  fields: TAgentVaultMemberProvidedField[],
  savedFields: ReadonlySet<TAgentVaultMemberProvidedField>,
  variableKeys?: string[]
) => {
  const keys = variableKeys ? new Set(variableKeys) : undefined;
  return z.object({ secret: z.string(), username: z.string() }).superRefine((data, ctx) => {
    fields.forEach((field) => {
      const formField = FORM_FIELD_OF[field];
      const value =
        field === AgentVaultVariableReferenceField.CredentialUsername
          ? data[formField].trim()
          : data[formField];
      const at = (message: string) =>
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [formField], message });
      const maxLength =
        field === AgentVaultVariableReferenceField.CredentialUsername
          ? MAX_USERNAME_LENGTH
          : MAX_LENGTH;

      if (!value) {
        if (!savedFields.has(field)) at("Required");
      } else if (value.length > maxLength) {
        at(`This can be at most ${maxLength} characters.`);
      } else if (!AGENT_VAULT_NO_CONTROL_CHARS_RE.test(value))
        at(AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE);
      else {
        // Only once the list has loaded: until then no key can be called missing.
        const missingKeys = keys
          ? new Set(findVariableReferences(value).filter((ref) => !keys.has(ref)))
          : undefined;
        const referenceError = variableReferenceError(value, missingKeys, { isPersonal: true });
        if (referenceError) at(referenceError);
      }
    });
  });
};

export type TPersonalValuesTarget = { service: TAgentVaultService };

type Props = {
  target: TPersonalValuesTarget | null;
  onOpenChange: (isOpen: boolean) => void;
};

/**
 * Sets the caller's own values for a service that leaves some of its fields to each member. Values never come back,
 * so ones already set are replaced in full by typing them again.
 */
export const PersonalValuesDialog = ({ target, onOpenChange }: Props) => {
  const { projectId } = useProject();
  const isOpen = Boolean(target);
  // Read from the service query rather than the copy the dialog opened with, so a refetch after an admin changes the
  // service (a save answered 409) shows the service as it is now.
  const { data: liveService } = useGetAgentVaultService(
    projectId,
    isOpen ? (target?.service.id ?? "") : ""
  );
  const service = liveService ?? target?.service;
  const personalValues = service?.personalValues;
  const setValues = useSetAgentVaultPersonalValues(projectId);
  const connectOauth = useConnectAgentVaultPersonalOauth(projectId);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const deleteValues = useDeleteAgentVaultPersonalValues(projectId);
  // A member keeps at most MAX_PERSONAL_VARIABLES, so one page holds every one of them.
  const { data: variablePage } = useListAgentVaultVariables(
    projectId,
    { scope: AgentVaultVariableScope.Personal, limit: MAX_PERSONAL_VARIABLES },
    { enabled: isOpen }
  );
  const variables = variablePage?.variables;
  const variableKeys = useMemo(() => variables?.map((variable) => variable.key), [variables]);

  const fields = useMemo(
    () =>
      // The username comes first, the way a basic credential reads.
      (personalValues?.fields ?? [])
        .map(({ field }) => field)
        .sort(
          (a, b) =>
            Number(b === AgentVaultVariableReferenceField.CredentialUsername) -
            Number(a === AgentVaultVariableReferenceField.CredentialUsername)
        ),
    [personalValues]
  );
  const savedFields = useMemo(
    () =>
      new Set(
        (personalValues?.fields ?? []).filter((entry) => entry.isSet).map((entry) => entry.field)
      ),
    [personalValues]
  );
  const missingFields = fields.filter((field) => !savedFields.has(field));
  const isComplete = savedFields.size > 0 && missingFields.length === 0;
  // Saved values never come back, so a complete set shows as saved until the member chooses to update it.
  const [isEditRequested, setIsEditRequested] = useState(false);
  const isEditing = isEditRequested || !isComplete;
  const formRef = useRef<HTMLFormElement>(null);
  const updateButtonRef = useRef<HTMLButtonElement>(null);
  const schema = useMemo(
    () => buildSchema(fields, savedFields, variableKeys),
    [fields, savedFields, variableKeys]
  );

  const formMethods = useForm<TFormData>({
    defaultValues: { secret: "", username: "" },
    resolver: zodResolver(schema)
  });
  const {
    control,
    handleSubmit,
    reset,
    formState: { isSubmitting }
  } = formMethods;

  // A new type gives the same fields a different meaning (a password becomes a token), so what was typed goes.
  useEffect(() => {
    if (isOpen) reset({ secret: "", username: "" });
    setIsEditRequested(false);
  }, [isOpen, service?.id, service?.credential.type, reset]);

  // One dialog for every field, settled once it has closed, as in the service sheet.
  const [isRemoveOpen, setIsRemoveOpen] = useState(false);
  const formValues = formMethods.watch();
  const referencedKeys = fields.flatMap((field) =>
    findVariableReferences(formValues[FORM_FIELD_OF[field]] ?? "")
  );
  const missingKeys = useMemo(() => {
    if (!variableKeys) return NO_MISSING_KEYS;
    const known = new Set(variableKeys);
    return new Set(referencedKeys.filter((key) => !known.has(key)));
    // Keyed on the joined list, which is new on every render as an array.
  }, [variableKeys, referencedKeys.join(",")]);
  const ownVariables = useMemo(() => ({ missingKeys, storedKeys: NO_STORED_KEYS }), [missingKeys]);

  const hostPattern = service ? hostPatternOf(service) : null;
  const template = hostPattern ? findTemplateForHostPattern(hostPattern) : undefined;
  const providerName = template?.name ?? service?.name;
  // A service that leaves its OAuth sign-in to each member takes the caller's account rather than typed values.
  const isOAuth = service?.credential.type === AgentVaultCredentialType.OAuth;
  const oauthConnection = personalValues?.fields.find((entry) => entry.oauth)?.oauth ?? null;
  const host = oauthProviderHostOf(service);
  const hasSavedValues = savedFields.size > 0 || Boolean(oauthConnection);
  const noun = credentialNoun(service?.credential.type);
  const pronoun = service?.credential.type === AgentVaultCredentialType.Basic ? "them" : "it";

  const storedKeysOf = (field: TAgentVaultMemberProvidedField) =>
    (personalValues?.fields.find((entry) => entry.field === field)?.variableReferences ?? []).map(
      (reference) => reference.key
    );
  const lastSetAt = personalValues?.fields.reduce<string | null>(
    (latest, { updatedAt }) => (updatedAt && (!latest || updatedAt > latest) ? updatedAt : latest),
    null
  );

  const onSubmit = async (data: TFormData) => {
    if (!service) return;
    try {
      await setValues.mutateAsync({
        serviceId: service.id,
        credentialType: service.credential.type,
        // A blank field keeps its saved value, so only the ones typed are sent.
        values: fields
          .map((field) => ({
            field,
            value:
              field === AgentVaultVariableReferenceField.CredentialUsername
                ? data.username.trim()
                : data[FORM_FIELD_OF[field]]
          }))
          .filter(({ value }) => value.length > 0)
      });
      createNotification({ text: `Saved your ${noun} for ${service.name}`, type: "success" });
      onOpenChange(false);
    } catch {
      // A failed request returns a 4xx that the global request handler surfaces as a toast
    }
  };

  const saveConnection = async (authorizationId: string) => {
    if (!service) return;
    await connectOauth.mutateAsync({
      serviceId: service.id,
      credentialType: AgentVaultCredentialType.OAuth,
      authorizationId
    });
    createNotification({
      text: `Connected your ${host} account for ${service.name}`,
      type: "success"
    });
    onOpenChange(false);
  };

  const handleRemove = async () => {
    if (!service) return;
    try {
      await deleteValues.mutateAsync({
        serviceId: service.id
      });
      createNotification({
        text: isOAuth
          ? `Your ${host} account was disconnected from ${service.name}`
          : `Removed your ${noun} for ${service.name}`,
        type: "success"
      });
      setIsRemoveOpen(false);
      onOpenChange(false);
    } catch {
      // A failed request returns a 4xx that the global request handler surfaces as a toast
    }
  };

  const titleNoun =
    service?.credential.type === AgentVaultCredentialType.Basic ? "Username and Password" : "Token";
  let title = `${isComplete ? "Your" : "Add Your"} ${titleNoun} for ${service?.name}`;
  let description = `Your sessions use your own ${noun} for this service. Only your sessions can use ${pronoun}.`;
  if (isOAuth) {
    title = `${oauthConnection ? "Your" : "Connect Your"} Account for ${service?.name}`;
    description =
      "Your sessions use your own account for this service. Only your sessions can use it.";
  }

  let status: keyof typeof SETUP_STATUS = "none";
  if (isComplete) status = "saved";
  else if (savedFields.size > 0) status = "incomplete";
  const StatusIcon = SETUP_STATUS[status].Icon;
  const credentialTypeOrDefault = service?.credential.type ?? AgentVaultCredentialType.Bearer;

  let detail: ReactNode;
  if (status === "saved")
    detail = (
      <>
        {lastSetAt && <span>Saved on {format(new Date(lastSetAt), "MMM d, yyyy")}</span>}
        {fields.map((field) => {
          const keys = storedKeysOf(field);
          return keys.length ? (
            <span key={field} className="flex flex-wrap items-center gap-1">
              Your {fieldLabel(credentialTypeOrDefault, field).toLowerCase()} uses
              <VariableKeyChips keys={keys} />
            </span>
          ) : null;
        })}
      </>
    );
  else
    detail = `Your sessions can't use ${service?.name} until you add your ${
      status === "incomplete"
        ? missingFields
            .map((field) => fieldLabel(credentialTypeOrDefault, field).toLowerCase())
            .join(" and ")
        : noun
    }.`;

  const startEditing = () => {
    setIsEditRequested(true);
    requestAnimationFrame(() =>
      formRef.current?.querySelector<HTMLElement>("input, textarea")?.focus()
    );
  };
  const stopEditing = () => {
    setIsEditRequested(false);
    reset({ secret: "", username: "" });
    requestAnimationFrame(() => updateButtonRef.current?.focus());
  };

  const removeButton = hasSavedValues ? (
    <Button type="button" variant="danger" onClick={() => setIsRemoveOpen(true)}>
      Remove
    </Button>
  ) : (
    <span />
  );

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent
        isPending={isSubmitting || setValues.isPending || connectOauth.isPending || isSigningIn}
        onOpenAutoFocus={(event) => {
          // Focus would land on Disconnect or Remove, the first button, so it goes to the main action instead.
          if (isOAuth) event.preventDefault();
          else if (!isEditing) {
            event.preventDefault();
            updateButtonRef.current?.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        {isOAuth && service && (
          <PersonalOAuthConnection
            service={service}
            connection={oauthConnection}
            isSaving={connectOauth.isPending}
            onAuthorized={saveConnection}
            onWaitingChange={setIsSigningIn}
            onClose={() => onOpenChange(false)}
            onDisconnect={() => setIsRemoveOpen(true)}
          />
        )}

        {!isOAuth && (
          <Item variant="outline">
            <ItemContent className="min-w-0 gap-1">
              <span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                <span className="truncate">
                  {providerName} {noun}
                </span>
                <Badge variant={SETUP_STATUS[status].variant}>
                  <StatusIcon />
                  {SETUP_STATUS[status].label}
                </Badge>
              </span>
              <span className="flex flex-col gap-0.5 text-xs text-muted">{detail}</span>
            </ItemContent>
          </Item>
        )}

        {!isOAuth && !isEditing && (
          <DialogFooter className="sm:justify-between">
            {removeButton}
            <div className="flex gap-2">
              <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              <Button ref={updateButtonRef} type="button" variant="outline" onClick={startEditing}>
                Update
              </Button>
            </div>
          </DialogFooter>
        )}

        {!isOAuth && isEditing && (
          <FormProvider {...formMethods}>
            <ServiceVariablesContext.Provider value={ownVariables}>
              <form ref={formRef} onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4">
                {fields.map((field) => {
                  const label = fieldLabel(credentialTypeOrDefault, field);
                  return (
                    <Controller
                      key={field}
                      control={control}
                      name={FORM_FIELD_OF[field]}
                      render={({ field: formField, fieldState }) => (
                        <Field>
                          <FieldLabel>{label}</FieldLabel>
                          <FieldContent>
                            <SecretInput
                              // The input is the service sheet's, typed against its form. This form names the
                              // same two fields, so only the type differs.
                              field={
                                formField as unknown as ControllerRenderProps<
                                  TServiceForm,
                                  TFormField
                                >
                              }
                              label={label}
                              placeholder={
                                savedFields.has(field)
                                  ? "Leave blank to keep your saved value"
                                  : "Enter a value"
                              }
                              isError={Boolean(fieldState.error)}
                              isUntouched={false}
                              hasStoredSecret={false}
                              canBeCleared={false}
                            />
                            <FieldError>{fieldState.error?.message}</FieldError>
                          </FieldContent>
                        </Field>
                      )}
                    />
                  );
                })}

                <DialogFooter className="sm:justify-between">
                  {removeButton}
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      isDisabled={isSubmitting}
                      onClick={isComplete ? stopEditing : () => onOpenChange(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      variant="av"
                      isPending={isSubmitting}
                      // Every field is saved and none was typed, so there is nothing to send.
                      isDisabled={fields.every(
                        (field) =>
                          savedFields.has(field) && !(formValues[FORM_FIELD_OF[field]] ?? "").trim()
                      )}
                    >
                      Save
                    </Button>
                  </div>
                </DialogFooter>
              </form>
            </ServiceVariablesContext.Provider>
          </FormProvider>
        )}

        <AlertDialog open={isRemoveOpen} onOpenChange={setIsRemoveOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {isOAuth
                  ? `Disconnect your ${host} account?`
                  : `Remove your ${noun} for ${service?.name}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {isOAuth
                  ? `Until you connect again, your sessions can't reach ${service?.name}.`
                  : `Until you add ${pronoun} again, your sessions can't reach ${service?.name}.${variables?.length ? " Your variables are kept." : ""}`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel variant="outline">Cancel</AlertDialogCancel>
              {/* A plain button rather than AlertDialogAction, which closes on click and would drop the
                  pending state before the request settles. */}
              <Button
                variant="danger"
                size="sm"
                isPending={deleteValues.isPending}
                onClick={handleRemove}
              >
                {isOAuth ? "Disconnect Account" : "Remove"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
};
