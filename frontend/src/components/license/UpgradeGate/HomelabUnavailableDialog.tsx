import { CircleAlert, House } from "lucide-react";

import { Alert, AlertDescription, AlertTitle, Button } from "@app/components/v3";

import { CONTACT_SALES_URL } from "./capability-upgrade-intents";
import { HomelabExclusion } from "./homelab";
import { UpgradeDialogLayout } from "./UpgradeDialogLayout";

type Props = {
  exclusion: HomelabExclusion;
  onOpenChange: (isOpen: boolean) => void;
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
};

export const HomelabUnavailableDialog = ({
  exclusion,
  onOpenChange,
  onOpenAutoFocus,
  onCloseAutoFocus
}: Props) => (
  <UpgradeDialogLayout
    scopeName="Homelab License"
    icon={<House className="size-10 text-muted" />}
    title={exclusion.feature}
    description="Not available in Homelab."
    onOpenChange={onOpenChange}
    onOpenAutoFocus={onOpenAutoFocus}
    onCloseAutoFocus={onCloseAutoFocus}
    footer={
      <Button data-upgrade-cta variant="org" className="w-full" onClick={() => onOpenChange(false)}>
        Close
      </Button>
    }
  >
    <Alert variant="info">
      <CircleAlert />
      <AlertTitle>Not Included in Homelab</AlertTitle>
      <AlertDescription>
        {exclusion.detail} To use it, this instance needs a different license.{" "}
        <a href={CONTACT_SALES_URL} target="_blank" rel="noopener noreferrer" className="underline">
          Contact sales
        </a>{" "}
        to discuss your options.
      </AlertDescription>
    </Alert>
  </UpgradeDialogLayout>
);
