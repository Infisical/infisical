import { BanIcon } from "lucide-react";

import { Badge } from "@app/components/v3";

export const WildcardsBlockedBadge = () => (
  <Badge variant="danger">
    <BanIcon />
    Wildcards Blocked
  </Badge>
);
