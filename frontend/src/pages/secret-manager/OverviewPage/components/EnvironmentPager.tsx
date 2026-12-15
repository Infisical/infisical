import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";

import { IconButton } from "@app/components/v3";
import { type EnvironmentScrollProps, useEnvironmentScroll } from "@app/hooks/useEnvironmentScroll";

export function EnvironmentPager(props: EnvironmentScrollProps) {
  const page = useEnvironmentScroll(props);
  if (!page) return null;
  return (
    <div className="mr-1.5 flex shrink-0 items-center">
      <span className="mr-1 text-xs text-muted tabular-nums" aria-live="polite">
        <span className="max-md:sr-only">Environments </span>
        {page.position}
      </span>
      <IconButton
        variant="ghost"
        size="xs"
        aria-label="Previous environment"
        disabled={!page.previous}
        onClick={page.previous}
      >
        <ChevronLeftIcon />
      </IconButton>
      <IconButton
        variant="ghost"
        size="xs"
        aria-label="Next environment"
        disabled={!page.next}
        onClick={page.next}
      >
        <ChevronRightIcon />
      </IconButton>
    </div>
  );
}
