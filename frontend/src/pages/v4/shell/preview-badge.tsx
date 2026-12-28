import { Badge } from "@infisical/cipher/ui/badge";

import { ProjectType } from "@app/hooks/api/projects/types";

const PREVIEW_PRODUCTS: Partial<Record<ProjectType, string>> = {
  [ProjectType.InfraManager]: "Infrastructure Management"
};

export const isPreviewProduct = (type: ProjectType) => type in PREVIEW_PRODUCTS;

export const PreviewBadge = ({ type, collapse }: { type: ProjectType; collapse?: boolean }) => (
  <Badge
    size="sm"
    collapse={collapse}
    reason={`${PREVIEW_PRODUCTS[type]} is in preview and subject to change. Not recommended for production use.`}
  >
    Preview
  </Badge>
);
