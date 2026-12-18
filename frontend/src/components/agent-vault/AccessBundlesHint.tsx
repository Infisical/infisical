import { PackageIcon } from "lucide-react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";

// The access bundles that give the caller a service or skill, behind one icon so the row stays a single line.
export const AccessBundlesHint = ({
  bundles
}: {
  bundles?: readonly { id: string; name: string }[];
}) => {
  if (!bundles?.length) return null;
  const label = `${bundles.length === 1 ? "Access bundle" : "Access bundles"}: ${bundles
    .map((bundle) => bundle.name)
    .join(", ")}`;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
          tabIndex={0}
          role="img"
          aria-label={label}
          data-row-interactive
          className="flex shrink-0 text-muted"
        >
          <PackageIcon aria-hidden className="size-3.5" />
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{label}</TooltipContent>
    </Tooltip>
  );
};
