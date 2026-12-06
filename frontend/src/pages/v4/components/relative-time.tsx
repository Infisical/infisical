import { Tooltip } from "@infisical/cipher/ui/tooltip";

import { timeAgo } from "@app/lib/fn/date";

import { formatDateTime } from "../access/roles";

export const RelativeTime = ({ date }: { date: string | Date }) => {
  const value = new Date(date);
  return (
    <Tooltip content={formatDateTime(value)}>
      <time dateTime={value.toISOString()} className="w-fit cursor-help">
        {timeAgo(value, new Date())}
      </time>
    </Tooltip>
  );
};
