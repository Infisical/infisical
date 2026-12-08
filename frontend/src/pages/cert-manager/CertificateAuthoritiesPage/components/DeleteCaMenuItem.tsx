import { ComponentProps, ReactNode } from "react";

import { DropdownMenuItem } from "@app/components/v3";

import { BlockedActionTooltip } from "../../CertificatesPage/components/BlockedActionTooltip";

type Props = {
  children: ReactNode;
  isAllowed: boolean;
  hasDeleteProtection: boolean;
  onClick: ComponentProps<typeof DropdownMenuItem>["onClick"];
};

export const DeleteCaMenuItem = ({ children, isAllowed, hasDeleteProtection, onClick }: Props) => (
  <BlockedActionTooltip
    reason={
      hasDeleteProtection
        ? "Turn off delete protection on this certificate authority before deleting it"
        : undefined
    }
  >
    <DropdownMenuItem
      variant="danger"
      isDisabled={!isAllowed || hasDeleteProtection}
      isDisabledFocusable={hasDeleteProtection}
      onClick={onClick}
    >
      {children}
    </DropdownMenuItem>
  </BlockedActionTooltip>
);
