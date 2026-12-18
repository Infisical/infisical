import { useEffect, useId } from "react";
import { CheckIcon, CopyIcon, KeyRoundIcon } from "lucide-react";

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
  Field,
  FieldLabel,
  IconButton,
  TextArea,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { useTimedReset } from "@app/hooks";
import { TCmek, useCmekEncapsulate } from "@app/hooks/api/cmeks";

type Props = {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  cmek: TCmek;
};

type FormProps = Pick<Props, "cmek"> & {
  cmekEncapsulate: ReturnType<typeof useCmekEncapsulate>;
};

const EncapsulateForm = ({ cmek, cmekEncapsulate }: FormProps) => {
  const fieldId = useId();
  const { reset: resetResult } = cmekEncapsulate;

  useEffect(() => resetResult, [resetResult]);

  const [copyCiphertextLabel, isCopyingCiphertext, setCopyCiphertextLabel] = useTimedReset<string>({
    initialState: "Copy ciphertext"
  });
  const [copySecretLabel, isCopyingSecret, setCopySecretLabel] = useTimedReset<string>({
    initialState: "Copy shared secret"
  });

  const handleEncapsulate = async () => {
    await cmekEncapsulate.mutateAsync({ keyId: cmek.id });
    createNotification({
      text: "Successfully encapsulated shared secret",
      type: "success"
    });
  };

  const result = cmekEncapsulate.data;

  return (
    <div>
      {result ? (
        <div className="mb-4 space-y-4">
          <Field>
            <div className="flex items-center justify-between">
              <FieldLabel htmlFor={`${fieldId}-ciphertext`}>Ciphertext (Base64)</FieldLabel>
              <Tooltip>
                <TooltipTrigger asChild>
                  <IconButton
                    type="button"
                    variant="outline"
                    size="xs"
                    aria-label="Copy Ciphertext"
                    onClick={async () => {
                      if (!(await copyToClipboardOrNotify(result.ciphertext))) return;
                      setCopyCiphertextLabel("Copied");
                    }}
                  >
                    {isCopyingCiphertext ? <CheckIcon /> : <CopyIcon />}
                  </IconButton>
                </TooltipTrigger>
                <TooltipContent>{copyCiphertextLabel}</TooltipContent>
              </Tooltip>
            </div>
            <TextArea id={`${fieldId}-ciphertext`} rows={4} readOnly value={result.ciphertext} />
          </Field>
          <Field>
            <div className="flex items-center justify-between">
              <FieldLabel htmlFor={`${fieldId}-shared-secret`}>Shared Secret (Base64)</FieldLabel>
              <Tooltip>
                <TooltipTrigger asChild>
                  <IconButton
                    type="button"
                    variant="outline"
                    size="xs"
                    aria-label="Copy Shared Secret"
                    onClick={async () => {
                      if (!(await copyToClipboardOrNotify(result.sharedSecret))) return;
                      setCopySecretLabel("Copied");
                    }}
                  >
                    {isCopyingSecret ? <CheckIcon /> : <CopyIcon />}
                  </IconButton>
                </TooltipTrigger>
                <TooltipContent>{copySecretLabel}</TooltipContent>
              </Tooltip>
            </div>
            <TextArea
              id={`${fieldId}-shared-secret`}
              rows={2}
              readOnly
              value={result.sharedSecret}
            />
          </Field>
        </div>
      ) : null}
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="ghost" type="button">
            {result ? "Close" : "Cancel"}
          </Button>
        </DialogClose>
        {!result && (
          <Button
            variant="project"
            type="button"
            onClick={handleEncapsulate}
            isPending={cmekEncapsulate.isPending}
            isDisabled={cmekEncapsulate.isPending}
          >
            <KeyRoundIcon />
            Encapsulate
          </Button>
        )}
      </DialogFooter>
    </div>
  );
};

export const CmekEncapsulateModal = ({ isOpen, onOpenChange, cmek }: Props) => {
  const cmekEncapsulate = useCmekEncapsulate();
  const hasResult = Boolean(cmekEncapsulate.data);

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent
        isPending={cmekEncapsulate.isPending}
        onInteractOutside={(event) => {
          if (hasResult) event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          if (hasResult) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Encapsulate Key</DialogTitle>
          <DialogDescription>
            Generate a fresh 32-byte shared secret and ciphertext using{" "}
            <span className="font-bold">{cmek?.name}</span>.
          </DialogDescription>
        </DialogHeader>
        {cmek && <EncapsulateForm cmek={cmek} cmekEncapsulate={cmekEncapsulate} />}
      </DialogContent>
    </Dialog>
  );
};
