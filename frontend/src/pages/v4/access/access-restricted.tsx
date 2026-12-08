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

export const AccessRestricted = ({
  missing = NONE
}: {
  missing?: readonly MissingPermission[];
}) => {
  const labels = missing.map(permissionLabel);
  const copy = copyFor(labels.length);
  const noun = labels.length > 1 ? "permissions" : "permission";
  return (
    <Empty>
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
  );
};
