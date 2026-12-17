import { type ReactNode, useState } from "react";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@infisical/cipher/ui/hover-card";

import styles from "./hint-card.module.css";

export const Hint = ({ children }: { children: ReactNode }) => (
  <span className={styles.hint}>{children}</span>
);

export const HintCard = ({
  trigger,
  children,
  asChild = false,
  align = "start"
}: {
  trigger: ReactNode;
  children: ReactNode;
  asChild?: boolean;
  align?: "start" | "center" | "end";
}) => {
  const [open, setOpen] = useState(false);
  return (
    <HoverCard open={open} onOpenChange={setOpen} openDelay={150} closeDelay={100}>
      <HoverCardTrigger asChild>
        {asChild ? (
          trigger
        ) : (
          <button
            type="button"
            className={styles.trigger}
            aria-expanded={open}
            data-row-interactive=""
            onClick={() => setOpen(true)}
          >
            {trigger}
          </button>
        )}
      </HoverCardTrigger>
      <HoverCardContent align={align}>{children}</HoverCardContent>
    </HoverCard>
  );
};
