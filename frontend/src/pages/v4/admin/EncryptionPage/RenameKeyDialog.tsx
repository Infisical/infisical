import { useRef, useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { MultiStep } from "@infisical/cipher/ui/multi-step";

import { readableFailure, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { KEY_LABEL_PLACEHOLDER, keyLabelError, MAX_KEY_LABEL_LENGTH } from "./key-label";

export type RenameKeyTarget = { label: string; name: string | null };

const RenameKey = ({ target, onClose }: { target: RenameKeyTarget; onClose: () => void }) => {
  const updateKeyName = useV4Adapter("admin").useUpdateEncryptionKeyName();
  const [draft, setDraft] = useState(target.name ?? "");
  const completed = useRef(false);
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: draft !== (target.name ?? ""),
    onDiscard: onClose
  });

  const submit = async () => {
    const name = draft.trim() || null;
    await updateKeyName
      .mutateAsync({ label: target.label, name })
      .catch(readableFailure("Couldn't update the encryption key label"));
    saved(name ? "Encryption key label updated." : "Encryption key label removed.");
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
        title={target.name ? "Edit encryption key label" : "Add encryption key label"}
        completeLabel="Save"
        onComplete={submit}
        steps={[
          {
            title: "Label",
            validate: () => {
              const error = keyLabelError(draft);
              return error ? { fields: { name: error } } : true;
            },
            content: (
              <Field label="Label" name="name" description="Leave blank to clear the label.">
                <Input
                  value={draft}
                  placeholder={KEY_LABEL_PLACEHOLDER}
                  maxLength={MAX_KEY_LABEL_LENGTH}
                  autoComplete="off"
                  onChange={(event) => setDraft(event.target.value)}
                />
              </Field>
            )
          }
        ]}
      />
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
};

export const RenameKeyDialog = ({
  target,
  onClose
}: {
  target: RenameKeyTarget | null;
  onClose: () => void;
}) => (target ? <RenameKey key={target.label} target={target} onClose={onClose} /> : null);
