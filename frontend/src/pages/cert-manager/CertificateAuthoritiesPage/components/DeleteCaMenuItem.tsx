import { ComponentProps, ReactNode } from "react";

import { DropdownMenuItem } from "@app/components/v3";

import { BlockedActionTooltip } from "../../CertificatesPage/components/BlockedActionTooltip";

type Props = {
  children: ReactNode;
  isAllowed?: boolean;
  hasDeleteProtection: boolean;
  accessReason?: string;
  onClick: ComponentProps<typeof DropdownMenuItem>["onClick"];
};

export const DeleteCaMenuItem = ({
  children,
  isAllowed = true,
  hasDeleteProtection,
  accessReason,
  onClick
}: Props) => {
  const reason =
    accessReason ??
    (hasDeleteProtection
      ? "Turn off delete protection on this certificate authority before deleting it"
      : undefined);

  return (
    <BlockedActionTooltip reason={reason}>
      <DropdownMenuItem
        variant="danger"
        isDisabled={!isAllowed || Boolean(reason)}
        isDisabledFocusable={Boolean(reason)}
        onClick={onClick}
      >
        {children}
      </DropdownMenuItem>
    </BlockedActionTooltip>
  );
};
