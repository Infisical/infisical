import { useLayoutEffect, useRef, useState } from "react";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle
} from "@infisical/cipher/ui/empty";
import { HalftoneFill } from "@infisical/cipher/ui/halftone";
import { Icon } from "@infisical/cipher/ui/icon";
import { CopyButton } from "@infisical/cipher/ui/sensitive-editor";

import { formatPermissionRequest } from "@app/helpers/permissionRequest";

import {
  type MissingPermission,
  permissionLabel,
  permissionRequestEntry
} from "./missing-permission";
import { saved } from "./toast";

import styles from "./access-restricted.module.css";

const NONE: readonly MissingPermission[] = [];
const copyFor = (count: number) => {
  if (!count) return { title: "You don't have access", body: "Ask an admin for access." };
  if (count === 1)
    return { title: "You're one permission away", body: "Ask an admin to add it to your role." };
  return {
    title: `You're ${count} permissions away`,
    body: "Ask an admin to add them to your role."
  };
};

const Halo = () => (
  <div className={styles.halo} aria-hidden="true">
    <HalftoneFill
      d="M50 0 C80 0 100 13 100 30 C100 47 80 60 50 60 C20 60 0 47 0 30 C0 13 20 0 50 0 Z"
      viewBox="0 0 100 60"
      fade="down"
      tone="hue"
      cell={5}
    />
  </div>
);

export const AccessRestricted = ({
  missing = NONE
}: {
  missing?: readonly MissingPermission[];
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
      <Halo />
      <div className={styles.content}>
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
                label="Copy request"
                value={formatPermissionRequest(missing.map(permissionRequestEntry))}
                onCopy={() => saved("Request copied")}
              />
            </div>
          )}
        </Empty>
      </div>
    </div>
  );
};
