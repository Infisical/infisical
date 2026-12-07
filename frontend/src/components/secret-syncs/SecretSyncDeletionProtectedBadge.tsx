import { ShieldCheckIcon } from "lucide-react";

import { Badge, Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";
import { SECRET_SYNC_MAP } from "@app/helpers/secretSyncs";
import { SecretSync } from "@app/hooks/api/secretSyncs";

type Props = {
  destination: SecretSync;
};

export const SecretSyncDeletionProtectedBadge = ({ destination }: Props) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <Badge variant="neutral" tabIndex={0}>
        <ShieldCheckIcon />
        Deletion Off
      </Badge>
    </TooltipTrigger>
    <TooltipContent className="max-w-xs text-xs">
      Prevent Secret Deletion is on, so secrets deleted in Infisical stay in{" "}
      {SECRET_SYNC_MAP[destination]?.name ?? "the destination"}.
    </TooltipContent>
  </Tooltip>
);
