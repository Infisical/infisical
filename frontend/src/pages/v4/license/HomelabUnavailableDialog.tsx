import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Icon } from "@infisical/cipher/ui/icon";

import { CONTACT_SALES_URL } from "@app/components/license/UpgradeGate/capability-upgrade-intents";
import type { HomelabExclusion } from "@app/components/license/UpgradeGate/homelab";

import { productHue } from "./product-hue";
import { UpgradeDialogLayout } from "./UpgradeDialogLayout";

type Props = {
  exclusion: HomelabExclusion;
  seed: string;
  onOpenChange: (isOpen: boolean) => void;
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
};

export const HomelabUnavailableDialog = ({
  exclusion,
  seed,
  onOpenChange,
  onOpenAutoFocus,
  onCloseAutoFocus
}: Props) => (
  <UpgradeDialogLayout
    scopeName="Homelab license"
    icon={<Icon name="home" size={24} />}
    title={exclusion.feature}
    description="Not available in Homelab."
    hue={productHue()}
    seed={seed}
    onOpenChange={onOpenChange}
    onOpenAutoFocus={onOpenAutoFocus}
    onCloseAutoFocus={onCloseAutoFocus}
    footer={
      <Button variant="accent" className="w-full" onClick={() => onOpenChange(false)}>
        Close
      </Button>
    }
  >
    <Alert tone="info" title="Not included in Homelab">
      {exclusion.detail} To use it, this instance needs a different license.{" "}
      <a href={CONTACT_SALES_URL} target="_blank" rel="noopener noreferrer" className="underline">
        Contact sales
      </a>{" "}
      to discuss your options.
    </Alert>
  </UpgradeDialogLayout>
);
