import { useEffect, useId, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { CheckCircle2Icon, CopyIcon, KeyRoundIcon } from "lucide-react";
import { z } from "zod";

import { copyToClipboardOrNotify, createNotification } from "@app/components/notifications";
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DiscardChangesAlertDialog,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  TextArea
} from "@app/components/v3";
import { validateKemCiphertext } from "@app/helpers/kms";
import { useDiscardChangesGuard, useTimedReset } from "@app/hooks";
import { TCmek, useCmekDecapsulate } from "@app/hooks/api/cmeks";

type FormData = {
  ciphertext: string;
};

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  cmek: TCmek;
};

type FormProps = Pick<Props, "cmek"> & {
  cmekDecapsulate: ReturnType<typeof useCmekDecapsulate>;
  onDirtyChange: (isDirty: boolean) => void;
};

const IMPLICIT_REJECTION_NOTE =
  "If the ciphertext was modified or came from a different key pair, ML-KEM returns a pseudorandom fallback secret. Verify it with authenticated encryption.";

const DecapsulateForm = ({ cmek, cmekDecapsulate, onDirtyChange }: FormProps) => {
  const fieldId = useId();
  const { reset: resetResult } = cmekDecapsulate;

  useEffect(() => resetResult, [resetResult]);

  const formSchema = useMemo(
    () =>
      z.object({
        ciphertext: z
          .string()
          .trim()
          .superRefine((val, ctx) => {
            const error = validateKemCiphertext(val, cmek.algorithm);
            if (error) ctx.addIssue({ code: z.ZodIssueCode.custom, message: error });
          })
      }),
    [cmek.algorithm]
  );

  const {
    handleSubmit,
    register,
    watch,
    formState: { isSubmitting, errors }
  } = useForm<FormData>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      ciphertext: ""
    }
  });

  const sharedSecret = cmekDecapsulate.data?.sharedSecret;
  const ciphertextValue = watch("ciphertext");

  useEffect(() => {
    onDirtyChange(Boolean(ciphertextValue) && !sharedSecret);
  }, [ciphertextValue, sharedSecret, onDirtyChange]);

  const [copyLabel, isCopying, setCopyLabel] = useTimedReset<string>({
    initialState: "Copy to Clipboard"
  });

  const handleDecapsulate = async (formData: FormData) => {
    await cmekDecapsulate.mutateAsync({ keyId: cmek.id, ciphertext: formData.ciphertext });
    createNotification({
      text: "Decapsulation completed",
      type: "success"
    });
  };

  const isBusy = isSubmitting || cmekDecapsulate.isPending;

  const handleCopy = async () => {
    if (!(await copyToClipboardOrNotify(sharedSecret ?? ""))) return;
    setCopyLabel("Copied to Clipboard");
  };

  let actionIcon = <KeyRoundIcon />;
  if (sharedSecret) {
    actionIcon = isCopying ? <CheckCircle2Icon /> : <CopyIcon />;
  }

  return (
    <form onSubmit={handleSubmit(handleDecapsulate)}>
      {sharedSecret ? (
        <Field className="mb-4">
          <FieldLabel htmlFor={`${fieldId}-shared-secret`}>Shared Secret (Base64)</FieldLabel>
          <TextArea id={`${fieldId}-shared-secret`} rows={3} readOnly value={sharedSecret} />
          <FieldDescription>{IMPLICIT_REJECTION_NOTE}</FieldDescription>
        </Field>
      ) : (
        <Field className="mb-4" data-invalid={Boolean(errors.ciphertext)}>
          <FieldLabel htmlFor={`${fieldId}-ciphertext`}>Ciphertext (Base64)</FieldLabel>
          <TextArea
            {...register("ciphertext")}
            id={`${fieldId}-ciphertext`}
            rows={4}
            disabled={isBusy}
            isError={Boolean(errors.ciphertext)}
            aria-describedby={errors.ciphertext ? `${fieldId}-ciphertext-error` : undefined}
          />
          <FieldDescription>{IMPLICIT_REJECTION_NOTE}</FieldDescription>
          <FieldError id={`${fieldId}-ciphertext-error`} errors={[errors.ciphertext]} />
        </Field>
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="ghost" type="button">
            {sharedSecret ? "Close" : "Cancel"}
          </Button>
        </DialogClose>
        <Button
          variant="project"
          onClick={sharedSecret ? handleCopy : undefined}
          type={sharedSecret ? "button" : "submit"}
          isPending={isBusy}
          isDisabled={isBusy}
        >
          {actionIcon}
          {sharedSecret ? copyLabel : "Decapsulate"}
        </Button>
      </DialogFooter>
    </form>
  );
};

export const CmekDecapsulateModal = ({ isOpen, onOpenChange, cmek }: Props) => {
  const cmekDecapsulate = useCmekDecapsulate();
  const [isDirty, setIsDirty] = useState(false);
  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty, onDiscard: () => onOpenChange(false) });

  return (
    <>
      <Dialog open={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : requestDiscard())}>
        <DialogContent isPending={cmekDecapsulate.isPending}>
          <DialogHeader>
            <DialogTitle>Decapsulate Key</DialogTitle>
            <DialogDescription>
              Decapsulate a 32-byte shared secret from an ML-KEM ciphertext using{" "}
              <span className="font-bold">{cmek?.name}</span>.
            </DialogDescription>
          </DialogHeader>
          {cmek && (
            <DecapsulateForm
              cmek={cmek}
              cmekDecapsulate={cmekDecapsulate}
              onDirtyChange={setIsDirty}
            />
          )}
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Ciphertext?"
        description="Closing this dialog clears the entered ciphertext from the form."
      />
    </>
  );
};
