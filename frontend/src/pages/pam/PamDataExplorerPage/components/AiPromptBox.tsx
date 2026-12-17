import { useEffect, useRef, useState } from "react";
import { SparklesIcon, SquareIcon } from "lucide-react";

import { Button } from "@app/components/v3/generic/Button";
import { Spinner } from "@app/components/v3/generic/Spinner";

import { AI_PROMPT_MAX_LENGTH } from "../data-explorer-types";

type Props = {
  position: { top: number; left: number };
  hasSelection: boolean;
  isGenerating: boolean;
  error: string | null;
  onGenerate: (prompt: string) => void;
  onStop: () => void;
  onClose: () => void;
};

const BOX_WIDTH = 480;
export const AI_PROMPT_BOX_HEIGHT = 72;

export function AiPromptBox({
  position,
  hasSelection,
  isGenerating,
  error,
  onGenerate,
  onStop,
  onClose
}: Props) {
  const [prompt, setPrompt] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const submit = () => {
    const trimmed = prompt.trim();
    if (!trimmed || isGenerating) return;
    onGenerate(trimmed);
  };

  return (
    <div
      className="absolute z-20 flex flex-col gap-1.5 rounded-md border border-border bg-popover p-2 shadow-lg"
      style={{
        top: position.top,
        left: `max(8px, min(${position.left}px, calc(100% - ${BOX_WIDTH + 8}px)))`,
        width: `min(${BOX_WIDTH}px, calc(100% - 16px))`
      }}
    >
      <div className="flex items-center gap-2">
        <SparklesIcon className="size-3.5 shrink-0 text-muted" />
        <input
          ref={inputRef}
          value={prompt}
          maxLength={AI_PROMPT_MAX_LENGTH}
          readOnly={isGenerating}
          aria-label="Describe the query"
          placeholder={
            hasSelection ? "Describe how to change the selected SQL" : "Describe the query you want"
          }
          className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted read-only:text-foreground/60"
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              if (isGenerating) onStop();
              onClose();
            }
          }}
        />
        {isGenerating ? (
          <>
            <Spinner size="xs" label="Generating SQL" />
            <Button size="xs" variant="outline" onClick={onStop} className="gap-1.5">
              <SquareIcon className="size-3 text-danger" />
              Stop
            </Button>
          </>
        ) : (
          <Button size="xs" onClick={submit} isDisabled={!prompt.trim()}>
            Generate
          </Button>
        )}
      </div>
      {error && <p className="px-5.5 text-xs text-danger">{error}</p>}
    </div>
  );
}
