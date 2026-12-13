import type { ReactNode } from "react";
import { useIsMobile } from "@infisical/cipher/hooks/use-mobile";
import { hueScope } from "@infisical/cipher/lib/hue";
import { useScheme } from "@infisical/cipher/scope";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@infisical/cipher/ui/dialog";
import { Halftone } from "@infisical/cipher/ui/halftone";

import styles from "./upgrade-dialog.module.css";

type Props = {
  scopeName: string;
  icon: ReactNode;
  title: string;
  description?: string;
  hue: number;
  seed: string;
  tier?: { index: number; count: number };
  busy?: boolean;
  fit?: boolean;
  onOpenChange: (isOpen: boolean) => void;
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
  children: ReactNode;
  footer: ReactNode;
};

// Focusing the primary action would inherit :focus-visible from a menu or keyboard opener and
// paint its ring before any keyboard use, so the dialog itself takes initial focus.
export const focusUpgradeDialog = (event: Event) => {
  event.preventDefault();
  (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
};

const WASH_LEVELS = [
  { reach: 200, depth: 0.4 },
  { reach: 340, depth: 0.65 },
  { reach: 520, depth: 0.95 }
];

const washLevel = (tier?: { index: number; count: number }) => {
  if (!tier || tier.count < 2) return 1;
  return Math.round((Math.max(0, tier.index) / (tier.count - 1)) * (WASH_LEVELS.length - 1));
};

// Light reads the hue tint, since the accent is too pale on the light tint for yellow hues.
const TierWash = ({ seed, level }: { seed: string; level: number }) => {
  const isDark = useScheme() === "dark";
  const scale = useIsMobile() ? 0.5 : 1;
  return WASH_LEVELS.map((wash, index) => (
    <div key={wash.reach} className={styles.wash} data-active={index === level || undefined}>
      <Halftone
        anchor="top-right"
        tone={isDark ? "accent" : "hue"}
        intensity={isDark ? 1 : 1.4}
        reach={wash.reach * scale}
        depth={wash.depth}
        seed={seed}
        ambient
      />
    </div>
  ));
};

export const UpgradeDialogLayout = ({
  scopeName,
  icon,
  title,
  description,
  hue,
  seed,
  tier,
  busy,
  fit,
  onOpenChange,
  onOpenAutoFocus,
  onCloseAutoFocus,
  children,
  footer
}: Props) => (
  <Dialog open onOpenChange={onOpenChange}>
    <DialogContent
      className={styles.content}
      aria-busy={busy || undefined}
      data-fit={fit || undefined}
      onOpenAutoFocus={(event) => {
        onOpenAutoFocus?.(event);
        if (!event.defaultPrevented) focusUpgradeDialog(event);
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <div className={styles.split} {...hueScope(hue, "pop")}>
        <aside className={styles.aside}>
          <TierWash seed={seed} level={washLevel(tier)} />
          <div className={styles.heading}>
            <span aria-hidden="true" className={styles.icon}>
              {icon}
            </span>
            <div className={styles.titles}>
              <span className={styles.scope}>{scopeName}</span>
              <DialogTitle className={styles.title}>{title}</DialogTitle>
              {description && (
                <DialogDescription className={styles.description}>{description}</DialogDescription>
              )}
              {tier && tier.count > 1 && (
                <span className={styles.steps} aria-hidden="true">
                  {Array.from({ length: tier.count }, (_, step) => (
                    <span
                      key={step}
                      className={styles.step}
                      data-on={step <= tier.index || undefined}
                    />
                  ))}
                </span>
              )}
            </div>
          </div>
        </aside>
        <div className={styles.main}>
          <div className={styles.body}>{children}</div>
          <div className={styles.footer}>{footer}</div>
        </div>
      </div>
    </DialogContent>
  </Dialog>
);
