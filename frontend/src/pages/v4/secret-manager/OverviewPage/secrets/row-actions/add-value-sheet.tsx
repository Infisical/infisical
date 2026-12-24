import { useState } from "react";
import { useDiscardChangesGuard } from "@infisical/cipher/hooks/use-discard-changes-guard";
import { useIsMobile } from "@infisical/cipher/hooks/use-mobile";
import { DiscardChangesAlertDialog } from "@infisical/cipher/ui/alert-dialog";
import { Button } from "@infisical/cipher/ui/button";
import { Field } from "@infisical/cipher/ui/field";
import { Inline } from "@infisical/cipher/ui/layout";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";
import { Textarea } from "@infisical/cipher/ui/textarea";

import type { Scope } from "../../secrets-model";
import { draftKey, useHeldDraft, useUnsavedEdit } from "../batch/unsaved-edits";
import { useReferenceCheck } from "../reference-check";
import type { ReferenceSourceOption } from "../reference-shortcut";
import { ReferenceSourcePicker } from "../reference-source-picker";
import { ReferenceEditor } from "../secret-references";

import flowStyles from "../flows/flows.module.css";

export function AddValueSheet({
  scope,
  name,
  environment,
  sources,
  reference,
  onAdd,
  onClose
}: {
  scope: Scope;
  name: string;
  environment: { value: string; label: string };
  sources: ReferenceSourceOption[];
  reference?: string;
  onAdd: (value: string, onFieldError: (message: string) => void) => Promise<boolean>;
  onClose: () => void;
}) {
  const mobile = useIsMobile();
  const checkReference = useReferenceCheck();
  const [value, setValue] = useState(reference ?? "");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const dirty = value !== "";
  const key = draftKey(scope.project, environment.value, scope.path, name);
  useHeldDraft(key, ([held]) => {
    if (held && !reference) setValue(held.secretValue);
  });
  const { release } = useUnsavedEdit(key, dirty && !saving, {
    getChanges: () => [
      {
        projectId: scope.project,
        environment: environment.value,
        secretPath: scope.path,
        secretKey: name,
        secretValue: value,
        originalValue: "",
        isCreate: true
      }
    ],
    settle: () => {
      release();
      onClose();
    },
    discard: () => {
      release();
      onClose();
    }
  });
  const { requestDiscard, discardDialogProps } = useDiscardChangesGuard({
    isDirty: dirty,
    onDiscard: () => {
      release();
      onClose();
    }
  });
  const submit = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    try {
      const problem = await checkReference(value, {
        ...scope,
        environment: environment.value,
        key: name
      });
      if (problem) {
        setError(problem);
        return;
      }
      if (await onAdd(value, setError)) onClose();
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <Sheet
        open
        onOpenChange={(next) => {
          if (!next) requestDiscard();
        }}
      >
        <SheetContent side={mobile ? "bottom" : "right"} size="md" pending={saving}>
          <SheetHeader>
            <SheetTitle>Add a value</SheetTitle>
            <SheetDescription>{`${name} in ${environment.label}`}</SheetDescription>
          </SheetHeader>
          <SheetBody>
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
            <form
              id="add-value-sheet"
              noValidate
              className={flowStyles.form}
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  event.preventDefault();
                  submit();
                }
              }}
            >
              <Field
                label="Value"
                error={error || undefined}
                actions={
                  sources.length && !dirty ? (
                    <ReferenceSourcePicker
                      sources={sources}
                      onPick={(next) => {
                        setValue(next);
                        setError("");
                      }}
                      onEscape={requestDiscard}
                    />
                  ) : undefined
                }
              >
                <ReferenceEditor
                  multiline
                  value={value}
                  scope={{ ...scope, environment: environment.value }}
                  onValueChange={(next) => {
                    setValue(next);
                    setError("");
                  }}
                >
                  {(control) => (
                    <Textarea
                      {...control}
                      placeholder={`Value in ${environment.label}`}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  )}
                </ReferenceEditor>
              </Field>
            </form>
          </SheetBody>
          <SheetFooter>
            <Inline gap={8} justify="end">
              <Button type="button" variant="ghost" onClick={requestDiscard}>
                Cancel
              </Button>
              <Button
                type="submit"
                form="add-value-sheet"
                disabledReason={dirty ? undefined : "Enter a value or pick a reference"}
                loading={saving}
              >
                Save
              </Button>
            </Inline>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <DiscardChangesAlertDialog {...discardDialogProps} />
    </>
  );
}
