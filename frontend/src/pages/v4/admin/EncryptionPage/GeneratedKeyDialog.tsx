import { useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { Alert } from "@infisical/cipher/ui/alert";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Checkbox } from "@infisical/cipher/ui/checkbox";
import { Code } from "@infisical/cipher/ui/code";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { MultiStep } from "@infisical/cipher/ui/multi-step";
import { Snippet } from "@infisical/cipher/ui/snippet";

import type { TCreatedEncryptionKeyRotation } from "@app/hooks/api/admin/types";

import { readableFailure, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { KEY_LABEL_PLACEHOLDER, keyLabelError, MAX_KEY_LABEL_LENGTH } from "./key-label";

const RemovedKey = ({
  removes
}: {
  removes: NonNullable<TCreatedEncryptionKeyRotation["removesExpiringKey"]>;
}) => {
  if (removes.name) return <strong>{removes.name}</strong>;
  if (removes.label)
    return (
      <>
        with ID <Code>{removes.label}</Code>
      </>
    );
  return "still expiring from an earlier rotation";
};

const GeneratedKey = ({
  generatedKey,
  onClose
}: {
  generatedKey: TCreatedEncryptionKeyRotation;
  onClose: () => void;
}) => {
  const updateKeyName = useV4Adapter("admin").useUpdateEncryptionKeyName();
  const [acceptsReplacement, setAcceptsReplacement] = useState(false);
  const [name, setName] = useState("");
  const completed = useRef(false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: name.trim() !== "",
    onDiscard: onClose
  });
  const removes = generatedKey.removesExpiringKey;

  const submit = async () => {
    const trimmed = name.trim();
    if (trimmed)
      await updateKeyName
        .mutateAsync({ label: generatedKey.label, name: trimmed })
        .catch(readableFailure("Couldn't save the encryption key label"));
    completed.current = true;
    onClose();
    return true;
  };

  return (
    <>
      <MultiStep
        variant="dialog"
        open
        onOpenChange={(open) => {
          if (open) return;
          if (completed.current) onClose();
          else requestDiscard();
        }}
        title="Copy your new encryption key"
        description="This is the only time it is shown. If you lose it before applying it, discard it and generate another."
        completeLabel="I have stored the key"
        onComplete={submit}
        steps={[
          {
            title: "Key",
            cancel: false,
            disabledReason:
              removes && !acceptsReplacement
                ? "Confirm that the expiring key is removed"
                : undefined,
            validate: () => {
              const error = keyLabelError(name);
              return error ? { fields: { name: error } } : true;
            },
            content: (
              <Stack gap={16}>
                <Field label="Set this environment variable" wide>
                  <Snippet
                    label="Encryption key environment variable"
                    value={`ENCRYPTION_KEY=${generatedKey.key}`}
                    copyLabel="Copy encryption key"
                    onCopy={() => saved("Copied encryption key")}
                  />
                </Field>
                <Field label="Label" name="name" optional>
                  <Input
                    value={name}
                    placeholder={KEY_LABEL_PLACEHOLDER}
                    maxLength={MAX_KEY_LABEL_LENGTH}
                    autoComplete="off"
                    onChange={(event) => setName(event.target.value)}
                  />
                </Field>
                <Field
                  wide
                  label="Key ID"
                  description="Store this alongside the key. It is how you identify which key a database backup needs."
                >
                  <Snippet
                    label="Key ID"
                    value={generatedKey.label}
                    copyLabel="Copy key ID"
                    onCopy={() => saved("Copied key ID")}
                  />
                </Field>
                {removes && (
                  <Checkbox
                    checked={acceptsReplacement}
                    onChange={setAcceptsReplacement}
                    label={
                      <>
                        Applying this key removes the key <RemovedKey removes={removes} />. Any
                        instance that started on this removed key will fail. The current active key
                        will not be removed, it will become the new expiring key.
                      </>
                    }
                  />
                )}
                <Alert tone="info">
                  Nothing has changed yet. Deploy this value, and the rotation takes effect when the
                  first instance starts with it.
                </Alert>
              </Stack>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
};

export const GeneratedKeyDialog = ({
  generatedKey,
  onClose
}: {
  generatedKey: TCreatedEncryptionKeyRotation | null;
  onClose: () => void;
}) =>
  generatedKey ? (
    <GeneratedKey key={generatedKey.label} generatedKey={generatedKey} onClose={onClose} />
  ) : null;
