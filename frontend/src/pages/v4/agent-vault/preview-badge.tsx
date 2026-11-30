import { Badge } from "@infisical/cipher/ui/badge";

export const PreviewBadge = ({ collapse }: { collapse?: boolean }) => (
  <Badge
    size="sm"
    collapse={collapse}
    reason="Agent Vault is in preview and subject to change. Not recommended for production use."
  >
    Preview
  </Badge>
);
