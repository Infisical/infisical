import { Badge } from "@infisical/cipher/ui/badge";
import { Tooltip } from "@infisical/cipher/ui/tooltip";

export const PreviewBadge = ({ collapse }: { collapse?: boolean }) => (
  <Tooltip content="Agent Vault is in preview and subject to change. Not recommended for production use.">
    <Badge size="sm" collapse={collapse}>
      Preview
    </Badge>
  </Tooltip>
);
