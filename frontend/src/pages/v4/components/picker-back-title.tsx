import type * as React from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Inline } from "@infisical/cipher/ui/layout";

/**
 * A sheet or dialog title led by a back control to the picker the item was chosen from, such as an
 * app or provider list. A previous step of a wizard keeps its Back button in the footer instead.
 */
export const PickerBackTitle = ({
  label,
  onBack,
  disabledReason,
  children
}: {
  /** The accessible name and tooltip, such as "Choose another app". */
  label: string;
  onBack: () => void;
  disabledReason?: string;
  children: React.ReactNode;
}) => (
  <Inline gap={8} align="center" wrap={false}>
    <Button
      variant="ghost"
      size="icon-sm"
      iconOnly
      icon="chev-left"
      disabledReason={disabledReason}
      onClick={onBack}
    >
      {label}
    </Button>
    {children}
  </Inline>
);
