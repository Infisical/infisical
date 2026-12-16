import { Button } from "@infisical/cipher/ui/button";
import { CodeBlock } from "@infisical/cipher/ui/code-block";

import { useFollowLog } from "@app/hooks/useFollowLog";

type Props = {
  label: string;
  log: string;
  startAtEnd: boolean;
};

export const RunLog = ({ label, log, startAtEnd }: Props) => {
  const { ref, isFollowing, jumpToLatest } = useFollowLog<HTMLDivElement>(
    log,
    startAtEnd,
    '[data-slot="code-block-content"]'
  );

  return (
    <div ref={ref}>
      <CodeBlock
        label={label}
        code={log}
        maxHeight="max(20rem, calc(100dvh - 22rem))"
        actions={
          isFollowing ? undefined : (
            <Button variant="ghost" size="sm" icon="arrow-down" onClick={jumpToLatest}>
              Jump to latest
            </Button>
          )
        }
      />
    </div>
  );
};
