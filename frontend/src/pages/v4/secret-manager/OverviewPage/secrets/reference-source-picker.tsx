import type { KeyboardEvent } from "react";
import { useEffect } from "react";
import { Button } from "@infisical/cipher/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@infisical/cipher/ui/dropdown-menu";
import { Link2Icon } from "lucide-react";

import { useValueLoader } from "../bridge/values";
import type { ReferenceSourceOption } from "./reference-shortcut";

import styles from "./overview.module.css";

export function ReferenceSourcePicker({
  sources,
  compact,
  onPick,
  onEscape
}: {
  sources: ReferenceSourceOption[];
  compact?: boolean;
  onPick: (reference: string) => void;
  onEscape: () => void;
}) {
  const loader = useValueLoader();
  const checking = sources.filter((option) => option.secret.value.status === "loading");
  const checkingKey = checking.map((option) => option.secret.id).join();
  useEffect(() => {
    if (checking.length) loader.request(checking.map((option) => option.secret));
  }, [loader, checkingKey]);
  const escape = (event: KeyboardEvent) => {
    if (event.key === "Escape") onEscape();
  };
  const [preferred] = sources;
  if (!preferred) return null;
  const usable = sources.find((option) => !option.block) ?? preferred;
  return (
    <span className={styles.quickActions}>
      <Button
        variant="ghost"
        size={compact ? "icon-xs" : "xs"}
        iconOnly={compact}
        icon={Link2Icon}
        disabledReason={usable.block}
        onMouseDown={(event) => event.preventDefault()}
        onKeyDown={escape}
        onClick={() => onPick(usable.reference)}
      >
        {`Reference ${usable.label}`}
      </Button>
      {sources.length > 1 && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              iconOnly
              icon="chev-down"
              onMouseDown={(event) => event.preventDefault()}
              onKeyDown={escape}
            >
              Reference another environment
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {sources.map((option) => (
              <DropdownMenuItem
                key={option.environment}
                disabledReason={option.block}
                onSelect={() => onPick(option.reference)}
              >
                {option.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </span>
  );
}
