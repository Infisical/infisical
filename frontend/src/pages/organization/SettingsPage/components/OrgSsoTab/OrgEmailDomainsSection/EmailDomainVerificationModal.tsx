import { type MouseEvent } from "react";
import { Copy, Info } from "lucide-react";

import { createNotification } from "@app/components/notifications";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Detail,
  DetailGroup,
  DetailLabel,
  DetailValue,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconButton,
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from "@app/components/v3";
import { copyToClipboard } from "@app/helpers/clipboard";
import { TEmailDomain, useVerifyEmailDomain } from "@app/hooks/api";
import { UsePopUpState } from "@app/hooks/usePopUp";

type Props = {
  popUp: UsePopUpState<["verifyDomain"]>;
  handlePopUpClose: (popUpName: keyof UsePopUpState<["verifyDomain"]>) => void;
  handlePopUpToggle: (popUpName: keyof UsePopUpState<["verifyDomain"]>, state?: boolean) => void;
};

export const EmailDomainVerificationModal = ({
  popUp,
  handlePopUpClose,
  handlePopUpToggle
}: Props) => {
  const domainData = popUp?.verifyDomain?.data as TEmailDomain | undefined;

  const { mutateAsync: verifyDomain, isPending } = useVerifyEmailDomain();

  const handleCopy = async (text: string, event: MouseEvent<HTMLButtonElement>) => {
    try {
      await copyToClipboard(text, event.currentTarget);
      createNotification({ text: "Copied to clipboard", type: "info" });
    } catch {
      createNotification({
        text: "Couldn't access the clipboard. Select the text and copy it manually.",
        type: "error"
      });
    }
  };

  const handleVerify = async () => {
    if (!domainData) return;
    try {
      await verifyDomain({ emailDomainId: domainData.id });
      createNotification({
        text: "Domain verified successfully!",
        type: "success"
      });
      handlePopUpClose("verifyDomain");
    } catch (error) {
      createNotification({
        text:
          (error as Error)?.message ||
          "Failed to verify domain. Please check your DNS records and try again.",
        type: "error"
      });
    }
  };

  const record = domainData?.verificationRecord;

  return (
    <Dialog
      open={popUp?.verifyDomain?.isOpen}
      onOpenChange={(isOpen) => handlePopUpToggle("verifyDomain", isOpen)}
    >
      <DialogContent className="max-w-lg" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Verify Email Domain</DialogTitle>
          <DialogDescription>
            Add the following DNS TXT record to verify ownership of {domainData?.domain ?? ""}.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <DetailGroup className="rounded-md border border-border bg-card p-4">
            <Detail>
              <DetailLabel>Record Type</DetailLabel>
              <DetailValue>{record?.type}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel className="flex items-center justify-between">
                Record Name
                <Tooltip>
                  <TooltipTrigger asChild>
                    <IconButton
                      aria-label="copy record name"
                      variant="ghost-muted"
                      size="xs"
                      onClick={(e) => handleCopy(record?.name ?? "", e)}
                    >
                      <Copy />
                    </IconButton>
                  </TooltipTrigger>
                  <TooltipContent>Copy</TooltipContent>
                </Tooltip>
              </DetailLabel>
              <DetailValue>{record?.name}</DetailValue>
            </Detail>
            <Detail>
              <DetailLabel className="flex items-center justify-between">
                Record Value
                <Tooltip>
                  <TooltipTrigger asChild>
                    <IconButton
                      aria-label="copy record value"
                      variant="ghost-muted"
                      size="xs"
                      onClick={(e) => handleCopy(record?.value ?? "", e)}
                    >
                      <Copy />
                    </IconButton>
                  </TooltipTrigger>
                  <TooltipContent>Copy</TooltipContent>
                </Tooltip>
              </DetailLabel>
              <DetailValue>{record?.value}</DetailValue>
            </Detail>
          </DetailGroup>
          <Alert variant="warning">
            <Info />
            <AlertTitle>DNS changes can take up to 48 hours to propagate</AlertTitle>
            <AlertDescription>
              Most updates propagate within minutes. The verification code expires 7 days after
              creation.
            </AlertDescription>
          </Alert>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => handlePopUpClose("verifyDomain")}>
            Close
          </Button>
          <Button variant="org" isPending={isPending} onClick={handleVerify}>
            Verify Domain
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
