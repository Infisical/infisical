import { useMemo, useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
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
import { EmptyState } from "@infisical/cipher/ui/empty";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Link } from "@infisical/cipher/ui/link";
import { DataList } from "@infisical/cipher/ui/list";
import { Loader } from "@infisical/cipher/ui/loader";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { SecretInput } from "@infisical/cipher/ui/secret-input";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Meta } from "@infisical/cipher/ui/text";

import {
  buildCreateHookRequest,
  buildUpdateHookRequest,
  hookSecretError,
  hookUrlError,
  isPlainHttpUrl,
  listNames
} from "@app/components/agent-vault/hooks/hookSchema";
import { UNCHANGED_SECRET } from "@app/components/agent-vault/service-sheet/serviceSchema";
import { agentVaultDescriptionSchema } from "@app/helpers/agentVaultDescription";
import { allResourcesSearch } from "@app/helpers/agentVaultResourceView";
import { isNativeServiceType } from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultHook } from "@app/hooks/api/agentVault/types";
import { slugSchema } from "@app/lib/schemas";

import { errorMessage, failed, readableFailure, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { v4Path } from "../../links";
import { ServiceGlyph, ServiceIconStack } from "./shared";

const servicesRoute = v4Path("/organizations/$orgId/projects/agent-vault/$projectId/services");
const nameSchema = slugSchema({ max: 64, field: "Name" });

export const HookUsedBy = ({ usedBy }: { usedBy: TAgentVaultHook["usedBy"] }) => {
  const { hostPatterns, nativeServices } = useMemo(
    () => ({
      hostPatterns: usedBy
        .filter((service) => !isNativeServiceType(service.type))
        .map((service) => service.hostPattern ?? service.name),
      nativeServices: usedBy
        .filter((service) => isNativeServiceType(service.type))
        .map((service) => ({ name: service.name, type: service.type }))
    }),
    [usedBy]
  );
  if (!usedBy.length) return <Meta>Unused</Meta>;
  return <ServiceIconStack hostPatterns={hostPatterns} nativeServices={nativeServices} />;
};

type THookDraft = { name: string; description: string; url: string; secret: string };

const draftOf = (hook?: TAgentVaultHook): THookDraft => ({
  name: hook?.name ?? "",
  description: hook?.description ?? "",
  url: hook?.url ?? "",
  secret: ""
});

const draftErrors = (draft: THookDraft, isCreate: boolean) => {
  const name = draft.name.trim()
    ? nameSchema.safeParse(draft.name.trim()).error?.issues[0]?.message
    : "Enter a name for the hook.";
  const description = agentVaultDescriptionSchema.safeParse(draft.description).error?.issues[0]
    ?.message;
  const secret = isCreate || draft.secret ? hookSecretError(draft.secret) : null;
  return Object.fromEntries(
    Object.entries({ name, description, url: hookUrlError(draft.url), secret }).filter(
      (entry): entry is [string, string] => Boolean(entry[1])
    )
  );
};

export const HookFormSheet = ({
  projectId,
  hook,
  initialName,
  onOpenChange,
  onSaved
}: {
  projectId: string;
  hook?: TAgentVaultHook;
  initialName?: string;
  onOpenChange: (open: boolean) => void;
  onSaved?: (hook: TAgentVaultHook) => void;
}) => {
  const resources = useV4Adapter("agentVaultResources");
  const create = resources.useCreateHook(projectId);
  const update = resources.useUpdateHook(projectId);
  const [draft, setDraft] = useState(() => ({
    ...draftOf(hook),
    ...(initialName && { name: initialName })
  }));
  const completed = useRef(false);
  const initial = draftOf(hook);
  const isDirty = (Object.keys(draft) as (keyof THookDraft)[]).some(
    (key) => draft[key] !== initial[key]
  );
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty,
    onDiscard: () => onOpenChange(false)
  });
  const change = (key: keyof THookDraft, value: string) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const complete = async () => {
    const form = {
      name: draft.name.trim(),
      description: draft.description.trim(),
      url: draft.url,
      secret: hook && !draft.secret ? UNCHANGED_SECRET : draft.secret
    };
    let result: TAgentVaultHook;
    try {
      result = hook
        ? await update.mutateAsync({ hookId: hook.id, ...buildUpdateHookRequest(hook, form) })
        : await create.mutateAsync(buildCreateHookRequest(form));
    } catch (error) {
      const message = errorMessage(error);
      if (message?.includes("already exists")) return { fields: { name: message } };
      return readableFailure(`Couldn't ${hook ? "save" : "create"} the hook`)(error);
    }
    saved(`Hook ${result.name} ${hook ? "updated" : "created"}`);
    completed.current = true;
    onSaved?.(result);
    onOpenChange(false);
    return undefined;
  };

  return (
    <>
      <MultiStep
        variant="sheet"
        completeVariant="accent"
        open
        onOpenChange={(next) => {
          if (next || completed.current) {
            onOpenChange(next);
            return;
          }
          requestDiscard();
        }}
        title={hook ? `Edit ${hook.name}` : "Create hook"}
        completeLabel={hook ? "Save" : "Create hook"}
        onComplete={complete}
        steps={[
          {
            title: "Hook",
            disabledReason: hook && !isDirty ? "No changes to save" : undefined,
            validate: () => {
              const fields = draftErrors(draft, !hook);
              return Object.keys(fields).length ? { fields } : true;
            },
            content: (
              <Stack gap={16}>
                <Field label="Name" name="name">
                  <Input
                    value={draft.name}
                    maxLength={64}
                    placeholder="approvals"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => change("name", event.target.value)}
                  />
                </Field>
                <Field label="Description" name="description" optional>
                  <Input
                    value={draft.description}
                    maxLength={256}
                    placeholder="Asks the on-call engineer before destructive calls"
                    onChange={(event) => change("description", event.target.value)}
                  />
                </Field>
                <Field
                  label="URL"
                  name="url"
                  description={
                    isPlainHttpUrl(draft.url)
                      ? "Requests and answers are sent unencrypted over http://."
                      : undefined
                  }
                >
                  <Input
                    value={draft.url}
                    placeholder="https://hooks.example.com/agent-vault"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => change("url", event.target.value)}
                  />
                </Field>
                <Field
                  label="Secret"
                  name="secret"
                  description={
                    hook
                      ? "Leave blank to keep the saved secret. Proxies switch to a new one on their next check-in."
                      : "Signs each check the proxy sends, so your server can verify it. It isn't shown again."
                  }
                >
                  <SecretInput
                    aria-label="Secret"
                    value={draft.secret}
                    placeholder={hook ? undefined : "At least 32 characters"}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(next) => change("secret", next)}
                  />
                </Field>
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
};

export const HookViewSheet = ({
  orgId,
  projectId,
  hook,
  loading,
  onOpenChange
}: {
  orgId: string;
  projectId: string;
  hook?: TAgentVaultHook;
  loading: boolean;
  onOpenChange: (open: boolean) => void;
}) => {
  const renderBody = () => {
    if (loading)
      return (
        <SheetBody>
          <Loader label="Loading hook" />
        </SheetBody>
      );
    if (!hook)
      return (
        <>
          <SheetHeader>
            <SheetTitle>Hook</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <EmptyState
              size="sm"
              media="bare"
              icon="search"
              title="Hook not found"
              description="It doesn't exist, or you don't have access to it."
            />
          </SheetBody>
        </>
      );
    return (
      <>
        <SheetHeader>
          <SheetTitle>{hook.name}</SheetTitle>
          {hook.description && <SheetDescription>{hook.description}</SheetDescription>}
        </SheetHeader>
        <SheetBody>
          <DataList
            variant="props"
            items={[
              ["URL", <span title={hook.url}>{hook.url}</span>],
              [
                "Used by",
                hook.usedBy.length ? (
                  <Stack gap={4}>
                    {hook.usedBy.map((service) => (
                      <Inline key={service.id} gap={8} align="center">
                        <ServiceGlyph
                          hostPattern={service.hostPattern}
                          serviceType={service.type}
                        />
                        <Link
                          link={{
                            to: servicesRoute,
                            params: { orgId, projectId },
                            search: allResourcesSearch
                          }}
                        >
                          {service.name}
                        </Link>
                      </Inline>
                    ))}
                  </Stack>
                ) : (
                  <Meta>Unused</Meta>
                )
              ]
            ]}
          />
        </SheetBody>
      </>
    );
  };

  return (
    <Sheet open onOpenChange={onOpenChange}>
      <SheetContent>{renderBody()}</SheetContent>
    </Sheet>
  );
};

export const DeleteHookDialog = ({
  projectId,
  hook,
  onOpenChange,
  onDeleted
}: {
  projectId: string;
  hook?: TAgentVaultHook;
  onOpenChange: (open: boolean) => void;
  onDeleted?: () => void;
}) => {
  const remove = useV4Adapter("agentVaultResources").useDeleteHook(projectId);
  const usedBy = hook?.usedBy ?? [];
  const names = listNames(usedBy.map((service) => service.name));
  let description = "This cannot be undone.";
  if (usedBy.length === 1)
    description = `It checks ${names}, which won't be checked after this. This cannot be undone.`;
  else if (usedBy.length > 1)
    description = `It checks ${names}. They won't be checked after this. This cannot be undone.`;

  return (
    <AlertDialog open={Boolean(hook)} onOpenChange={onOpenChange}>
      <AlertDialogContent tone="danger" confirmText="delete">
        <AlertDialogHeader>
          <AlertDialogTitle>{`Delete ${hook?.name ?? ""}?`}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={async () => {
              if (!hook) return;
              try {
                await remove.mutateAsync(hook.id);
                saved(`Hook ${hook.name} deleted`);
                onOpenChange(false);
                onDeleted?.();
              } catch (error) {
                failed("Couldn't delete the hook", error);
              }
            }}
          >
            Delete
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
