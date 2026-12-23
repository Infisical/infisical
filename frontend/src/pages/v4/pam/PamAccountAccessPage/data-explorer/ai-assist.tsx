import { type ReactNode, useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Input } from "@infisical/cipher/ui/input";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger
} from "@infisical/cipher/ui/popover";
import { SparklesIcon } from "lucide-react";

import {
  OrgPermissionActions,
  OrgPermissionSubjects
} from "@app/context/OrgPermissionContext/types";

import { useOrgId, useOrgPermission } from "../../../access/permissions";
import { orgHref } from "../../../links";
import { AI_PROMPT_MAX_LENGTH } from "./protocol";

import styles from "./data-explorer.module.css";

export type PromptAnchor = { top: number; bottom: number; left: number };

export const AiPromptPopover = ({
  anchor,
  hasSelection,
  isGenerating,
  error,
  onGenerate,
  onStop,
  onClose
}: {
  anchor: PromptAnchor;
  hasSelection: boolean;
  isGenerating: boolean;
  error: string | null;
  onGenerate: (prompt: string) => void;
  onStop: () => void;
  onClose: () => void;
}) => {
  const [prompt, setPrompt] = useState("");
  const virtualRef = {
    current: {
      getBoundingClientRect: () =>
        DOMRect.fromRect({
          x: anchor.left,
          y: anchor.top,
          width: 0,
          height: anchor.bottom - anchor.top
        })
    }
  };
  const submit = () => {
    const trimmed = prompt.trim();
    if (trimmed && !isGenerating) onGenerate(trimmed);
  };

  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (open) return;
        if (isGenerating) onStop();
        onClose();
      }}
    >
      <PopoverAnchor virtualRef={virtualRef} />
      <PopoverContent align="start" className={styles.aiPrompt}>
        <form
          className={styles.aiPromptRow}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Input
            aria-label="Describe the query"
            icon={SparklesIcon}
            value={prompt}
            maxLength={AI_PROMPT_MAX_LENGTH}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder={
              hasSelection
                ? "Describe how to change the selected SQL"
                : "Describe the query you want"
            }
            disabledReason={isGenerating ? "Wait for the SQL, or stop it" : undefined}
            error={error ?? undefined}
          />
          {isGenerating ? (
            <Button
              key="stop"
              variant="outline"
              size="sm"
              icon="pause"
              type="button"
              onClick={onStop}
            >
              Stop
            </Button>
          ) : (
            <Button
              key="generate"
              size="sm"
              type="submit"
              disabledReason={prompt.trim() ? undefined : "Describe the query first"}
            >
              Generate
            </Button>
          )}
        </form>
      </PopoverContent>
    </Popover>
  );
};

export const AiSetupPopover = ({
  hasNoAccess,
  open,
  onOpenChange,
  children
}: {
  hasNoAccess?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) => {
  const orgId = useOrgId();
  const { permission } = useOrgPermission();
  const canEditSettings =
    !hasNoAccess && permission.can(OrgPermissionActions.Edit, OrgPermissionSubjects.Settings);

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent align="start" className={styles.aiSetup}>
        <PopoverTitle>Write SQL with AI</PopoverTitle>
        <PopoverDescription>
          Describe a query, and your organization&apos;s AI model writes it in the editor.
          {hasNoAccess &&
            " You don't have access to your organization's AI connection. Ask an organization admin for access."}
          {!hasNoAccess &&
            (canEditSettings
              ? " Set up a model in Organization Settings, then reopen this session."
              : " Ask an organization admin to set up an AI model in Organization Settings.")}
        </PopoverDescription>
        {canEditSettings && (
          <Button variant="outline" size="sm" icon="external" asChild>
            <a href={orgHref(orgId, "/settings")} target="_blank" rel="noopener noreferrer">
              Set Up AI Model
            </a>
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
};
