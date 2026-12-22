import { useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from "@app/components/v3";

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  identityName: string;
  // The state the identity is in now: the dialog offers the opposite.
  isDisabled: boolean;
  onConfirm: (isDisabled: boolean) => Promise<unknown>;
};

export const SetIdentityDisabledDialog = ({
  open,
  onOpenChange,
  identityName,
  isDisabled,
  onConfirm
}: Props) => {
  const [isPending, setIsPending] = useState(false);

  const handleConfirm = async () => {
    if (isPending) return;

    setIsPending(true);
    try {
      await onConfirm(!isDisabled);
      onOpenChange(false);
    } catch {
      // The shared mutation handler shows the error. Keep the dialog open so the user can retry.
    } finally {
      setIsPending(false);
    }
  };

  return (
    <AlertDialog isPending={isPending} open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {isDisabled ? "Enable" : "Disable"} {identityName}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {isDisabled
              ? "This machine identity will be able to log in again. Access tokens issued before it was disabled will work again unless they have expired or been revoked."
              : "This machine identity will not be able to log in with any auth method, and its existing access tokens will stop working. Its configuration and access are kept, and you can enable it again at any time."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            type="button"
            variant={isDisabled ? "outline" : "danger"}
            onClick={(event) => {
              event.preventDefault();
              handleConfirm().catch(() => undefined);
            }}
          >
            {isDisabled ? "Enable" : "Disable"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
