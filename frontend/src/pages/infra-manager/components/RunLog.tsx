import { ArrowDownIcon } from "lucide-react";

import { Button, CodeBlock } from "@app/components/v3";
import { useFollowLog } from "@app/hooks/useFollowLog";

type Props = {
  label: string;
  log: string;
  startAtEnd: boolean;
};

export const RunLog = ({ label, log, startAtEnd }: Props) => {
  const { ref, isFollowing, jumpToLatest } = useFollowLog<HTMLPreElement>(log, startAtEnd);

  return (
    <div className="relative">
      <CodeBlock
        ref={ref}
        value={log}
        label={label}
        className="max-h-[max(20rem,calc(100dvh-22rem))] overflow-y-auto"
      />
      {!isFollowing && (
        <Button
          variant="outline"
          size="xs"
          className="absolute right-4 bottom-3 bg-popover shadow-sm"
          onClick={jumpToLatest}
        >
          <ArrowDownIcon />
          Jump to latest
        </Button>
      )}
    </div>
  );
};
