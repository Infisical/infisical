import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { CheckCircle2Icon, CopyIcon, InfoIcon, UnlockIcon } from "lucide-react";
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
import { validateKemWrappedKey } from "@app/helpers/kms";
import { useDiscardChangesGuard, useTimedReset } from "@app/hooks";
import { TCmek, useCmekUnwrapKey } from "@app/hooks/api/cmeks";

type FormData = {
  wrappedKey: string;
};

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  cmek: TCmek;
};

type FormProps = Pick<Props, "cmek"> & {
  cmekUnwrapKey: ReturnType<typeof useCmekUnwrapKey>;
  onDirtyChange: (isDirty: boolean) => void;
};

const UnwrapKeyForm = ({ cmek, cmekUnwrapKey, onDirtyChange }: FormProps) => {
  const fieldId = useId();
  const { reset: resetResult } = cmekUnwrapKey;

  useEffect(() => resetResult, [resetResult]);

  const formSchema = useMemo(
    () =>
      z.object({
        wrappedKey: z
          .string()
          .trim()
          .superRefine((val, ctx) => {
            const error = validateKemWrappedKey(val, cmek.algorithm);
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
      wrappedKey: ""
    }
  });

  const rawPlaintext = cmekUnwrapKey.data?.plaintext;
  const [shouldDecode, setShouldDecode] = useState(false);
  const displayedPlaintext = useMemo(() => {
    if (rawPlaintext === undefined) return undefined;
    return shouldDecode ? Buffer.from(rawPlaintext, "base64").toString("utf8") : rawPlaintext;
  }, [rawPlaintext, shouldDecode]);
  const wrappedKeyValue = watch("wrappedKey");

  useEffect(() => {
    onDirtyChange(Boolean(wrappedKeyValue) && rawPlaintext === undefined);
  }, [wrappedKeyValue, rawPlaintext, onDirtyChange]);

  const [copyLabel, isCopying, setCopyLabel] = useTimedReset<string>({
    initialState: "Copy to Clipboard"
  });
  const copyVersionRef = useRef(0);

  const handleUnwrapKey = async (formData: FormData) => {
    await cmekUnwrapKey.mutateAsync({ keyId: cmek.id, wrappedKey: formData.wrappedKey });
    createNotification({
      text: "Successfully unwrapped key material",
      type: "success"
    });
  };

  const isBusy = isSubmitting || cmekUnwrapKey.isPending;

  const handleCopy = async () => {
    const version = copyVersionRef.current;
    if (!(await copyToClipboardOrNotify(displayedPlaintext ?? ""))) return;
    if (copyVersionRef.current === version) {
      setCopyLabel("Copied to Clipboard");
    }
  };

  let actionIcon = <UnlockIcon />;
  if (displayedPlaintext !== undefined) {
    actionIcon = isCopying ? <CheckCircle2Icon /> : <CopyIcon />;
  }

  return (
    <form onSubmit={handleSubmit(handleUnwrapKey)}>
      {displayedPlaintext !== undefined ? (
        <Field className="mb-4">
          <FieldLabel htmlFor={`${fieldId}-plaintext`}>
            {shouldDecode ? "Unwrapped Key Material" : "Unwrapped Key Material (Base64)"}
          </FieldLabel>
          <TextArea id={`${fieldId}-plaintext`} rows={4} readOnly value={displayedPlaintext} />
        </Field>
      ) : (
        <Field className="mb-4" data-invalid={Boolean(errors.wrappedKey)}>
          <FieldLabel htmlFor={`${fieldId}-wrapped-key`}>Wrapped Key (Base64)</FieldLabel>
          <TextArea
            {...register("wrappedKey")}
            id={`${fieldId}-wrapped-key`}
            rows={4}
            disabled={isBusy}
            isError={Boolean(errors.wrappedKey)}
            aria-describedby={errors.wrappedKey ? `${fieldId}-wrapped-key-error` : undefined}
          />
          <FieldDescription>Base64-encoded hybrid wrapped key envelope.</FieldDescription>
          <FieldError id={`${fieldId}-wrapped-key-error`} errors={[errors.wrappedKey]} />
        </Field>
      )}
      <Field orientation="horizontal" className="mb-6">
        <Toggle
          id={`${fieldId}-decode-base-64`}
          checked={shouldDecode}
          disabled={isBusy}
          onCheckedChange={(checked) => {
            copyVersionRef.current += 1;
            setCopyLabel("Copy to Clipboard");
            setShouldDecode(checked);
          }}
        />
        <FieldLabel htmlFor={`${fieldId}-decode-base-64`}>Decode Base64</FieldLabel>
        <Tooltip hoverable selectable={false} delayDuration={50}>
          <TooltipTrigger asChild>
            <IconButton type="button" variant="ghost" size="xs" aria-label="About Base64 decoding">
              <InfoIcon />
            </IconButton>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs" sideOffset={5}>
            Toggle this switch on if your data was originally plain text.
          </TooltipContent>
        </Tooltip>
      </Field>
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="ghost" type="button">
            {displayedPlaintext !== undefined ? "Close" : "Cancel"}
          </Button>
        </DialogClose>
        <Button
          variant="project"
          onClick={displayedPlaintext !== undefined ? handleCopy : undefined}
          type={displayedPlaintext !== undefined ? "button" : "submit"}
          isPending={isBusy}
          isDisabled={isBusy}
        >
          {actionIcon}
          {displayedPlaintext !== undefined ? copyLabel : "Unwrap Key"}
        </Button>
      </DialogFooter>
    </form>
  );
};

export const CmekUnwrapKeyModal = ({ isOpen, onOpenChange, cmek }: Props) => {
  const cmekUnwrapKey = useCmekUnwrapKey();
  const [isDirty, setIsDirty] = useState(false);
  const { confirmDiscard, isDiscardDialogOpen, requestDiscard, setIsDiscardDialogOpen } =
    useDiscardChangesGuard({ isDirty, onDiscard: () => onOpenChange(false) });

  return (
    <>
      <Dialog open={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : requestDiscard())}>
        <DialogContent isPending={cmekUnwrapKey.isPending}>
          <DialogHeader>
            <DialogTitle>Unwrap Key</DialogTitle>
            <DialogDescription>
              Unwrap a wrapped data key using <span className="font-bold">{cmek?.name}</span>.
            </DialogDescription>
          </DialogHeader>
          {cmek && (
            <UnwrapKeyForm cmek={cmek} cmekUnwrapKey={cmekUnwrapKey} onDirtyChange={setIsDirty} />
          )}
        </DialogContent>
      </Dialog>
      <DiscardChangesAlertDialog
        open={isDiscardDialogOpen}
        onOpenChange={setIsDiscardDialogOpen}
        onDiscard={confirmDiscard}
        title="Discard Wrapped Key?"
        description="Closing this dialog clears the entered wrapped key from the form."
      />
    </>
  );
};
