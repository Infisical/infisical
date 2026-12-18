import { useEffect, useId, useState } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { CheckCircle2Icon, CopyIcon, InfoIcon, LockIcon } from "lucide-react";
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
  IconButton,
  TextArea,
  Toggle,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { validateKemWrapPlaintext } from "@app/helpers/kms";
import { useDiscardChangesGuard, useTimedReset } from "@app/hooks";
import { TCmek, useCmekWrapKey } from "@app/hooks/api/cmeks";

const formSchema = z
  .object({
    plaintext: z.string(),
    isBase64Encoded: z.boolean()
  })
  .superRefine((data, ctx) => {
    const error = validateKemWrapPlaintext(data.plaintext, data.isBase64Encoded);
    if (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["plaintext"],
        message: error
      });
    }
  });

export type FormData = z.infer<typeof formSchema>;

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  cmek: TCmek;
};

type FormProps = Pick<Props, "cmek"> & {
  cmekWrapKey: ReturnType<typeof useCmekWrapKey>;
  onDirtyChange: (isDirty: boolean) => void;
};

const WrapKeyForm = ({ cmek, cmekWrapKey, onDirtyChange }: FormProps) => {
  const fieldId = useId();
  const { reset: resetResult } = cmekWrapKey;

  useEffect(() => resetResult, [resetResult]);

  const {
    handleSubmit,
    register,
    control,
    watch,
    clearErrors,
    formState: { isSubmitting, errors }
  } = useForm<FormData>({
    resolver: zodResolver(formSchema),
    defaultValues: {
      plaintext: "",
      isBase64Encoded: false
    }
  });

  const wrappedKey = cmekWrapKey.data?.wrappedKey;
  const plaintextValue = watch("plaintext");
  const isBase64EncodedValue = watch("isBase64Encoded");

  useEffect(() => {
    onDirtyChange((Boolean(plaintextValue) || isBase64EncodedValue) && !wrappedKey);
  }, [plaintextValue, isBase64EncodedValue, wrappedKey, onDirtyChange]);

  const [copyLabel, isCopying, setCopyLabel] = useTimedReset<string>({
    initialState: "Copy to Clipboard"
  });

  const handleWrapKey = async (formData: FormData) => {
    await cmekWrapKey.mutateAsync({
      keyId: cmek.id,
      plaintext: formData.isBase64Encoded ? formData.plaintext.trim() : formData.plaintext,
      isBase64Encoded: formData.isBase64Encoded
    });
    createNotification({
      text: "Successfully wrapped key material",
      type: "success"
    });
  };

  const isBusy = isSubmitting || cmekWrapKey.isPending;

  const handleCopy = async () => {
    if (!(await copyToClipboardOrNotify(wrappedKey ?? ""))) return;
    setCopyLabel("Copied to Clipboard");
  };

  let actionIcon = <LockIcon />;
  if (wrappedKey) {
    actionIcon = isCopying ? <CheckCircle2Icon /> : <CopyIcon />;
  }

  return (
    <form onSubmit={handleSubmit(handleWrapKey)}>
      {wrappedKey ? (
        <Field className="mb-4">
          <FieldLabel htmlFor={`${fieldId}-wrapped-key`}>Wrapped Key (Base64)</FieldLabel>
          <TextArea id={`${fieldId}-wrapped-key`} rows={4} readOnly value={wrappedKey} />
        </Field>
      ) : (
        <>
          <Field className="mb-4" data-invalid={Boolean(errors.plaintext)}>
            <FieldLabel htmlFor={`${fieldId}-plaintext`}>Key Material</FieldLabel>
            <TextArea
              {...register("plaintext")}
              id={`${fieldId}-plaintext`}
              rows={4}
              disabled={isBusy}
              isError={Boolean(errors.plaintext)}
              aria-describedby={errors.plaintext ? `${fieldId}-plaintext-error` : undefined}
            />
            <FieldDescription>1 to 65,536 bytes before Base64 encoding.</FieldDescription>
            <FieldError id={`${fieldId}-plaintext-error`} errors={[errors.plaintext]} />
          </Field>
          <Controller
            control={control}
            name="isBase64Encoded"
            render={({ field: { onChange, value } }) => (
              <Field orientation="horizontal" className="mb-6">
                <Toggle
                  id={`${fieldId}-encode-base-64`}
                  checked={value}
                  disabled={isBusy}
                  onCheckedChange={(checked) => {
                    onChange(checked);
                    clearErrors("plaintext");
                  }}
                />
                <FieldLabel htmlFor={`${fieldId}-encode-base-64`}>
                  Data is Base64 encoded
                </FieldLabel>
                <Tooltip hoverable selectable={false} delayDuration={50}>
                  <TooltipTrigger asChild>
                    <IconButton
                      type="button"
                      variant="ghost"
                      size="xs"
                      aria-label="About Base64 encoding"
                    >
                      <InfoIcon />
                    </IconButton>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-xs" sideOffset={5}>
                    Toggle this switch on if your key material is already Base64 encoded.
                  </TooltipContent>
                </Tooltip>
              </Field>
            )}
          />
        </>
      )}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="ghost" type="button">
            {wrappedKey ? "Close" : "Cancel"}
          </Button>
        </DialogClose>
        <Button
          variant="project"
          onClick={wrappedKey ? handleCopy : undefined}
          type={wrappedKey ? "button" : "submit"}
          isPending={isBusy}
          isDisabled={isBusy}
        >
          {actionIcon}
          {wrappedKey ? copyLabel : "Wrap Key"}
        </Button>
      </DialogFooter>
    </form>
  );
};

export const CmekWrapKeyModal = ({ isOpen, onOpenChange, cmek }: Props) => {
  const cmekWrapKey = useCmekWrapKey();
  const [isDirty, setIsDirty] = useState(false);
  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty, onDiscard: () => onOpenChange(false) });

  return (
    <>
      <Dialog open={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : requestDiscard())}>
        <DialogContent isPending={cmekWrapKey.isPending}>
          <DialogHeader>
            <DialogTitle>Wrap Key</DialogTitle>
            <DialogDescription>
              Wrap data key material using <span className="font-bold">{cmek?.name}</span> with
              ML-KEM, HKDF-SHA256, and AES-256-GCM.
            </DialogDescription>
          </DialogHeader>
          {cmek && <WrapKeyForm cmek={cmek} cmekWrapKey={cmekWrapKey} onDirtyChange={setIsDirty} />}
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Key Material?"
        description="Closing this dialog clears the entered key material from the form."
      />
    </>
  );
};
