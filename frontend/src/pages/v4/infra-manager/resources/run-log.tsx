import { useMemo } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { CodeBlock } from "@infisical/cipher/ui/code-block";

import { parseAnsi, stripAnsi } from "@app/hooks/api/infraManager";
import { useFollowLog } from "@app/hooks/useFollowLog";

import styles from "./run-log.module.css";

type Props = {
  label: string;
  log: string;
  startAtEnd: boolean;
};

const MAX_HEIGHT = "max(20rem, calc(100dvh - 22rem))";

export const RunLog = ({ label, log, startAtEnd }: Props) => {
  const { ref, isFollowing, jumpToLatest } = useFollowLog<HTMLDivElement>(
    log,
    startAtEnd,
    '[data-slot="code-block-content"]'
  );
  const segments = useMemo(() => parseAnsi(log), [log]);
  const plain = useMemo(() => stripAnsi(log), [log]);
  const isStyled = segments.some(
    (segment) => segment.color || segment.isBold || segment.isUnderlined
  );
  const actions = isFollowing ? undefined : (
    <Button variant="ghost" size="sm" icon="arrow-down" onClick={jumpToLatest}>
      Jump to latest
    </Button>
  );

  return (
    <div ref={ref}>
      {isStyled ? (
        <CodeBlock label={label} copyValue={plain} actions={actions}>
          <pre
            data-slot="code-block-content"
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region has to be reachable by keyboard
            tabIndex={0}
            role="region"
            aria-label={label}
            className={styles.log}
          >
            {segments.map((segment, index) => (
              <span
                // eslint-disable-next-line react/no-array-index-key -- a log only grows, so a segment keeps its position
                key={index}
                className={
                  [
                    segment.color && styles[segment.color],
                    segment.isBold && styles.bold,
                    segment.isUnderlined && styles.underlined
                  ]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
              >
                {segment.text}
              </span>
            ))}
          </pre>
        </CodeBlock>
      ) : (
        <CodeBlock label={label} code={plain} maxHeight={MAX_HEIGHT} actions={actions} />
      )}
    </div>
  );
};
