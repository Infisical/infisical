import { useLayoutEffect, useRef, useState } from "react";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle
} from "@infisical/cipher/ui/empty";
import { Icon } from "@infisical/cipher/ui/icon";
import { CopyButton } from "@infisical/cipher/ui/sensitive-editor";

import { permissionLabel, type MissingPermission } from "./missing-permission";
import { saved } from "./toast";

import styles from "./access-restricted.module.css";

export type AccessRestrictedLayout = "table" | "cards" | "detail";

const NONE: readonly MissingPermission[] = [];
const ROWS = ["a", "b", "c", "d", "e", "f", "g", "h"];
const CARDS = ["a", "b", "c", "d", "e", "f"];
const FACTS = ["a", "b", "c", "d", "e"];

const copyFor = (count: number) => {
  if (!count) return { title: "You don't have access", body: "Ask an admin for access." };
  if (count === 1)
    return { title: "You're one permission away", body: "Ask an admin to add it to your role." };
  return {
    title: `You're ${count} permissions away`,
    body: "Ask an admin to add them to your role."
  };
};

const Backdrop = ({ layout }: { layout: AccessRestrictedLayout }) => (
  <div className={styles.backdrop} data-layout={layout} aria-hidden="true" inert>
    {layout === "table" && (
      <>
        <div className={styles.toolbar}>
          <span className={styles.search} />
          <span className={styles.action} />
        </div>
        <div className={styles.table}>
          {ROWS.map((id) => (
            <div key={id} className={styles.ghostRow}>
              <span />
              <span />
              <span />
            </div>
          ))}
        </div>
      </>
    )}
    {layout === "cards" && (
      <div className={styles.cards}>
        {CARDS.map((id) => (
          <span key={id} className={styles.ghostCard} />
        ))}
      </div>
    )}
    {layout === "detail" && (
      <div className={styles.detail}>
        <div className={styles.aside}>
          {FACTS.map((id) => (
            <span key={id} />
          ))}
        </div>
        <div className={styles.main}>
          <span className={styles.section} />
          <span className={styles.section} />
        </div>
      </div>
    )}
  </div>
);

export const AccessRestricted = ({
  missing = NONE,
  layout = "table"
}: {
  missing?: readonly MissingPermission[];
  layout?: AccessRestrictedLayout;
}) => {
  const labels = missing.map(permissionLabel);
  const copy = copyFor(labels.length);
  const noun = labels.length > 1 ? "permissions" : "permission";
  const emptyRef = useRef<HTMLDivElement>(null);
  const [framed, setFramed] = useState(false);
  useLayoutEffect(() => {
    setFramed(emptyRef.current?.dataset.size === "sm");
  }, []);
  return (
    <div className={styles.page} data-framed={framed || undefined}>
      <Backdrop layout={layout} />
      <div className={styles.card}>
        <Empty ref={emptyRef}>
          <EmptyMedia>
            <Icon icon="lock" />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>{copy.title}</EmptyTitle>
            <EmptyDescription>{copy.body}</EmptyDescription>
          </EmptyHeader>
          {labels.length > 0 && (
            <div className={styles.block}>
              <dl className={styles.list} aria-label={`Missing ${noun}`}>
                {labels.map((label) => (
                  <div key={`${label.action}:${label.subject}`} className={styles.row}>
                    <dt>{label.action}</dt>
                    <dd>{label.subject}</dd>
                  </div>
                ))}
              </dl>
              <CopyButton
                iconOnly
                label={`Copy ${noun}`}
                value={labels.map((label) => `${label.action} on ${label.subject}`).join("\n")}
                onCopy={() => saved(`Missing ${noun} copied`)}
              />
            </div>
          )}
        </Empty>
      </div>
    </div>
  );
};
