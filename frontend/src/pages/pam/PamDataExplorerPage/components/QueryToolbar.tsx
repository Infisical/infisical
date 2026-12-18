import { CheckIcon, PlayIcon, RotateCcwIcon, SparklesIcon, SquareIcon } from "lucide-react";

import { Button } from "@app/components/v3/generic/Button";

import { AiSetupPopover } from "./AiSetupPopover";

const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");

type Props = {
  isRunning: boolean;
  isInTransaction: boolean;
  hasSelection: boolean;
  onRun: () => void;
  isRunDisabled?: boolean;
  onCommit: () => void;
  onRollback: () => void;
  onCancel: () => void;
  onAskAi?: () => void;
  isAskAiDisabled?: boolean;
  isAiAvailable?: boolean;
  hasNoAiAccess?: boolean;
  isAiSetupOpen?: boolean;
  onAiSetupOpenChange?: (open: boolean) => void;
};

export function QueryToolbar({
  isRunning,
  isInTransaction,
  hasSelection,
  onRun,
  isRunDisabled,
  onCommit,
  onRollback,
  onCancel,
  onAskAi,
  isAskAiDisabled,
  isAiAvailable,
  hasNoAiAccess,
  isAiSetupOpen = false,
  onAiSetupOpenChange
}: Props) {
  const askAiButton = onAskAi && (
    <Button
      size="xs"
      variant="outline"
      onClick={isAiAvailable ? onAskAi : undefined}
      isDisabled={isAskAiDisabled}
      className="gap-1.5"
    >
      <SparklesIcon className="size-3" />
      {hasSelection ? "Edit SQL" : "Generate SQL"}
      <span className="opacity-60">{isMac ? "⌘" : "Ctrl"} I</span>
    </Button>
  );

  return (
    <div className="flex shrink-0 items-center justify-between border-b border-border bg-background px-3 py-1.5">
      <div className="flex items-center gap-3">
        {isRunning ? (
          <Button size="xs" variant="outline" onClick={onCancel} className="gap-1.5">
            <SquareIcon className="size-3 text-danger" />
            Cancel
          </Button>
        ) : (
          <Button size="xs" onClick={() => onRun()} isDisabled={isRunDisabled} className="gap-1.5">
            <PlayIcon className="size-3" />
            {hasSelection ? "Run Selection" : "Run"}
            <span className="opacity-60">{isMac ? "⌘" : "Ctrl"} ↵</span>
          </Button>
        )}
        {askAiButton &&
          (isAiAvailable ? (
            askAiButton
          ) : (
            <AiSetupPopover
              hasNoAccess={hasNoAiAccess}
              isOpen={isAiSetupOpen}
              onOpenChange={(open) => onAiSetupOpenChange?.(open)}
            >
              {askAiButton}
            </AiSetupPopover>
          ))}
        {isInTransaction && (
          <>
            <Button
              size="xs"
              variant="success"
              onClick={onCommit}
              isDisabled={isRunning}
              className="gap-1.5"
            >
              <CheckIcon className="size-3" />
              Commit
            </Button>
            <Button
              size="xs"
              variant="danger"
              onClick={onRollback}
              isDisabled={isRunning}
              className="gap-1.5"
            >
              <RotateCcwIcon className="size-3" />
              Rollback
            </Button>
          </>
        )}
      </div>
      {isInTransaction && (
        <span className="rounded bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning">
          Transaction open
        </span>
      )}
    </div>
  );
}
