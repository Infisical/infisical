import { type ReactNode, useMemo, useRef, useState } from "react";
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@infisical/cipher/ui/dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Item } from "@infisical/cipher/ui/item";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { SmallText } from "@infisical/cipher/ui/text";

import { hostPatternOf } from "@app/components/agent-vault/service-sheet/serviceSchema";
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
  AgentVaultVariableScope
} from "@app/hooks/api/agentVault/enums";
import type {
  TAgentVaultMemberProvidedField,
  TAgentVaultService
} from "@app/hooks/api/agentVault/types";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { formatDay } from "./agent-vault-utils";
import { PersonalOAuthForm } from "./service-oauth";
import { ServiceIcon } from "./shared";
import { StoredSecretInput, StoredVariableKeys } from "./variable-input";

const MAX_USERNAME_LENGTH = 256;
const MAX_LENGTH = 8192;

const fieldLabel = (
  credentialType: AgentVaultCredentialType,
  field: TAgentVaultMemberProvidedField
) => {
  if (field === AgentVaultVariableReferenceField.CredentialUsername) return "Username";
  return credentialType === AgentVaultCredentialType.Basic ? "Password" : "Token";
};

const credentialNoun = (credentialType: AgentVaultCredentialType) =>
  credentialType === AgentVaultCredentialType.Basic ? "username and password" : "token";

const SETUP_STATUS = {
  none: { text: "Not set up", tone: "outline" },
  incomplete: { text: "Incomplete", tone: "warn" },
  saved: { text: "Saved", tone: "ok" }
} as const;

const PersonalValuesForm = ({
  projectId,
  service,
  onOpenChange
}: {
  projectId: string;
  service: TAgentVaultService;
  onOpenChange: (open: boolean) => void;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const setValues = resources.useSetPersonalValues(projectId);
  const deleteValues = resources.useDeletePersonalValues(projectId);
  const { data: variablePage } = resources.useVariables(projectId, {
    scope: AgentVaultVariableScope.Personal,
    limit: MAX_PERSONAL_VARIABLES
  });
  const variableKeys = useMemo(
    () =>
      variablePage ? new Set(variablePage.variables.map((variable) => variable.key)) : undefined,
    [variablePage]
  );
  const { personalValues } = service;
  const fields = (personalValues?.fields ?? [])
    .map(({ field }) => field)
    .sort(
      (a, b) =>
        Number(b === AgentVaultVariableReferenceField.CredentialUsername) -
        Number(a === AgentVaultVariableReferenceField.CredentialUsername)
    );
  const savedFields = new Set(
    (personalValues?.fields ?? []).filter((entry) => entry.isSet).map((entry) => entry.field)
  );
  const missingFields = fields.filter((field) => !savedFields.has(field));
  const hasSavedValues = savedFields.size > 0;
  const isComplete = hasSavedValues && missingFields.length === 0;

  const [values, setFormValues] = useState<Partial<Record<TAgentVaultMemberProvidedField, string>>>(
    {}
  );
  const [errors, setErrors] = useState<Partial<Record<TAgentVaultMemberProvidedField, string>>>({});
  const [editRequested, setEditRequested] = useState(false);
  const editing = editRequested || !isComplete;
  const [pending, setPending] = useState(false);
  const [removing, setRemoving] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const updateButton = useRef<HTMLButtonElement>(null);

  const credentialType = service.credential.type;
  const noun = credentialNoun(credentialType);
  const pronoun = credentialType === AgentVaultCredentialType.Basic ? "them" : "it";
  const hostPattern = hostPatternOf(service);
  const providerName =
    (hostPattern ? findTemplateForHostPattern(hostPattern)?.name : undefined) ?? service.name;
  const lastSetAt = personalValues?.fields.reduce<string | null>(
    (latest, { updatedAt }) => (updatedAt && (!latest || updatedAt > latest) ? updatedAt : latest),
    null
  );
  const valueOf = (field: TAgentVaultMemberProvidedField) => {
    const value = values[field] ?? "";
    return field === AgentVaultVariableReferenceField.CredentialUsername ? value.trim() : value;
  };

  const errorOf = (field: TAgentVaultMemberProvidedField) => {
    const value = valueOf(field);
    const maxLength =
      field === AgentVaultVariableReferenceField.CredentialUsername
        ? MAX_USERNAME_LENGTH
        : MAX_LENGTH;
    if (!value) return savedFields.has(field) ? undefined : "Required";
    if (value.length > maxLength) return `This can be at most ${maxLength} characters.`;
    if (!AGENT_VAULT_NO_CONTROL_CHARS_RE.test(value)) return AGENT_VAULT_NO_CONTROL_CHARS_MESSAGE;
    const missing = variableKeys
      ? new Set(findVariableReferences(value).filter((key) => !variableKeys.has(key)))
      : undefined;
    return variableReferenceError(value, missing, { isPersonal: true }) ?? undefined;
  };

  const storedKeysOf = (field: TAgentVaultMemberProvidedField) =>
    savedFields.has(field)
      ? (
          personalValues?.fields.find((entry) => entry.field === field)?.variableReferences ?? []
        ).map((reference) => reference.key)
      : [];

  let status: keyof typeof SETUP_STATUS = "none";
  if (isComplete) status = "saved";
  else if (hasSavedValues) status = "incomplete";

  let detail: ReactNode;
  if (status === "saved")
    detail = (
      <Stack gap={2}>
        {lastSetAt && <SmallText muted>Saved on {formatDay(lastSetAt)}</SmallText>}
        {fields.map((field) => {
          const keys = storedKeysOf(field);
          return keys.length ? (
            <SmallText key={field} muted>
              <StoredVariableKeys
                intro={`Your ${fieldLabel(credentialType, field).toLowerCase()} uses`}
                keys={keys}
              />
            </SmallText>
          ) : null;
        })}
      </Stack>
    );
  else
    detail = `Your sessions can't use ${service.name} until you add your ${
      status === "incomplete"
        ? missingFields
            .map((field) => fieldLabel(credentialType, field).toLowerCase())
            .join(" and ")
        : noun
    }.`;

  const nothingTyped = fields.every((field) => savedFields.has(field) && !valueOf(field));
  const busyReason = pending ? "Wait for the save to finish" : undefined;

  const startEditing = () => {
    setEditRequested(true);
    requestAnimationFrame(() =>
      form.current?.querySelector<HTMLElement>("input, textarea")?.focus()
    );
  };
  const stopEditing = () => {
    setEditRequested(false);
    setFormValues({});
    setErrors({});
    requestAnimationFrame(() => updateButton.current?.focus());
  };

  return (
    <>
      <DialogContent
        pending={pending}
        onOpenAutoFocus={(event) => {
          if (editing) return;
          event.preventDefault();
          updateButton.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {isComplete
              ? `Your ${noun} for ${service.name}`
              : `Add your ${noun} for ${service.name}`}
          </DialogTitle>
          <DialogDescription>
            {`Your sessions use your own ${noun} for this service. Only your sessions can use ${pronoun}.`}
          </DialogDescription>
        </DialogHeader>
        <Item
          variant="outline"
          media={<ServiceIcon hostPattern={hostPattern} serviceType={service.type} />}
          title={`${providerName} ${noun}`}
          badge={
            <Badge tone={SETUP_STATUS[status].tone} dot>
              {SETUP_STATUS[status].text}
            </Badge>
          }
          description={detail}
        />
        {editing && (
          <form
            ref={form}
            id="agent-vault-personal-values"
            autoComplete="off"
            onSubmit={async (event) => {
              event.preventDefault();
              const next = Object.fromEntries(fields.map((field) => [field, errorOf(field)]));
              setErrors(next);
              if (Object.values(next).some(Boolean)) return;
              setPending(true);
              try {
                await setValues.mutateAsync({
                  serviceId: service.id,
                  credentialType,
                  values: fields
                    .map((field) => ({ field, value: valueOf(field) }))
                    .filter(({ value }) => value.length > 0)
                });
                saved(`Saved your ${noun} for ${service.name}`);
                onOpenChange(false);
              } catch (error) {
                failed(`Failed to save your ${noun}`, error);
              } finally {
                setPending(false);
              }
            }}
          >
            <Stack gap={16}>
              {fields.map((field) => {
                const label = fieldLabel(credentialType, field);
                return (
                  <Field key={field} label={label} error={errors[field]}>
                    <StoredSecretInput
                      label={label}
                      hasStored={false}
                      placeholder={
                        savedFields.has(field)
                          ? "Leave blank to keep your saved value"
                          : "Enter a value"
                      }
                      value={values[field] ?? ""}
                      invalid={Boolean(errors[field])}
                      onChange={(value) => setFormValues((prev) => ({ ...prev, [field]: value }))}
                    />
                  </Field>
                );
              })}
            </Stack>
          </form>
        )}
        <DialogFooter>
          <Inline gap={8} justify="between" style={{ width: "100%" }}>
            {hasSavedValues ? (
              <Button
                variant="danger-ghost"
                disabledReason={busyReason}
                onClick={() => setRemoving(true)}
              >
                Remove
              </Button>
            ) : (
              <span />
            )}
            {editing ? (
              <Inline gap={8}>
                <Button
                  variant="ghost"
                  disabledReason={busyReason}
                  onClick={isComplete ? stopEditing : () => onOpenChange(false)}
                >
                  Cancel
                </Button>
                <Button
                  variant="accent"
                  type="submit"
                  form="agent-vault-personal-values"
                  loading={pending}
                  disabledReason={nothingTyped ? "Enter a value first" : undefined}
                >
                  Save
                </Button>
              </Inline>
            ) : (
              <Inline gap={8}>
                <Button variant="ghost" onClick={() => onOpenChange(false)}>
                  Close
                </Button>
                <Button ref={updateButton} variant="outline" onClick={startEditing}>
                  Update
                </Button>
              </Inline>
            )}
          </Inline>
        </DialogFooter>
      </DialogContent>
      <AlertDialog open={removing} onOpenChange={setRemoving}>
        <AlertDialogContent tone="danger">
          <AlertDialogHeader>
            <AlertDialogTitle>{`Remove your ${noun} for ${service.name}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {`Until you add ${pronoun} again, your sessions can't reach ${service.name}.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={async () => {
                try {
                  await deleteValues.mutateAsync({ serviceId: service.id });
                  saved(`Removed your ${noun} for ${service.name}`);
                  onOpenChange(false);
                } catch (error) {
                  failed(`Failed to remove your ${noun}`, error);
                }
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

export const PersonalValuesDialog = ({
  projectId,
  service,
  onOpenChange
}: {
  projectId: string;
  service?: TAgentVaultService;
  onOpenChange: (open: boolean) => void;
}) => (
  <Dialog open={Boolean(service)} onOpenChange={onOpenChange}>
    {service &&
      (service.credential.type === AgentVaultCredentialType.OAuth ? (
        <PersonalOAuthForm
          key={`${service.id}:${service.credential.type}`}
          projectId={projectId}
          service={service}
          onOpenChange={onOpenChange}
        />
      ) : (
        <PersonalValuesForm
          key={`${service.id}:${service.credential.type}`}
          projectId={projectId}
          service={service}
          onOpenChange={onOpenChange}
        />
      ))}
  </Dialog>
);
