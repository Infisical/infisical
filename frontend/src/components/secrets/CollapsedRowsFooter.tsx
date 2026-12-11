import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";

import { Button, CardFooter } from "@app/components/v3";

export const CollapsedRowsFooter = ({
  onShowMore,
  onShowFewer
}: {
  onShowMore?: () => void;
  onShowFewer?: () => void;
}) => (
  <CardFooter className="justify-end">
    {onShowFewer && (
      <Button variant="ghost" size="xs" onClick={onShowFewer}>
        Show Fewer
        <ChevronUpIcon />
      </Button>
    )}
    {onShowMore && (
      <Button variant="ghost" size="xs" onClick={onShowMore}>
        Show More
        <ChevronDownIcon />
      </Button>
    )}
  </CardFooter>
);
