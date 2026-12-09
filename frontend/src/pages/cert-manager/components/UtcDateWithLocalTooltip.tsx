import { format } from "date-fns";

import { Tooltip, TooltipContent, TooltipTrigger } from "@app/components/v3";

export const formatDateUTC = (dateString: string) =>
  new Date(dateString).toUTCString().replace("GMT", "UTC");

export const UtcDateWithLocalTooltip = ({ date }: { date: string }) => (
  <Tooltip>
    <TooltipTrigger asChild>
      <button type="button" className="cursor-default">
        {formatDateUTC(date)}
      </button>
    </TooltipTrigger>
    <TooltipContent side="right">{`${format(new Date(date), "EEE, dd MMM yyyy HH:mm:ss")} (Local)`}</TooltipContent>
  </Tooltip>
);
