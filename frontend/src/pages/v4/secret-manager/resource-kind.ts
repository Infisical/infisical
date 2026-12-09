import type { ResourceKind } from "./OverviewPage/secrets-model";

import styles from "./resource-kind.module.css";

export const kindTone = (kind: ResourceKind) => ({
  className: styles.kind,
  "data-kind": kind
});
