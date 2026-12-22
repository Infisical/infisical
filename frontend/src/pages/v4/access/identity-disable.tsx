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
} from "@infisical/cipher/ui/alert-dialog";
import { Badge } from "@infisical/cipher/ui/badge";

import { failed, saved } from "./toast";

export const DisabledIdentityBadge = () => (
  <Badge
    tone="bad"
    reason="This machine identity cannot log in, and its access tokens are refused until it is enabled"
  >
    Disabled
  </Badge>
);

export const SetIdentityDisabledDialog = ({
  identity,
  onClose,
  onConfirm
}: {
  // The identity as it is now: the dialog offers the opposite state.
  identity: { name: string; isDisabled: boolean } | undefined;
  onClose: () => void;
  onConfirm: (isDisabled: boolean) => Promise<unknown>;
}) => {
  const [pending, setPending] = useState(false);
  const enabling = Boolean(identity?.isDisabled);
  const name = identity?.name ?? "machine identity";
  return (
    <AlertDialog open={Boolean(identity)} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent
        tone={enabling ? "neutral" : "danger"}
        icon={enabling ? "check" : "pause"}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{enabling ? `Enable ${name}?` : `Disable ${name}?`}</AlertDialogTitle>
          <AlertDialogDescription>
            {enabling
              ? "It will be able to log in again. Access tokens issued before it was disabled will work again unless they have expired or been revoked."
              : "It will not be able to log in with any auth method, and its existing access tokens will stop working. Its configuration and access are kept, and you can enable it again at any time."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant={enabling ? "primary" : "destructive"}
            loading={pending}
            onClick={async (event) => {
              event.preventDefault();
              if (!identity) return;
              setPending(true);
              try {
                await onConfirm(!identity.isDisabled);
                saved(`Successfully ${enabling ? "enabled" : "disabled"} machine identity`);
                onClose();
              } catch (error) {
                failed(`Failed to ${enabling ? "enable" : "disable"} machine identity`, error);
              } finally {
                setPending(false);
              }
            }}
          >
            {enabling ? "Enable" : "Disable"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
