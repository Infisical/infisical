import { Icon, type IconName } from "@infisical/cipher/ui/icon";
import { FingerprintIcon, ImportIcon, type LucideIcon } from "lucide-react";

import type { ResourceKind } from "./OverviewPage/secrets-model";
import { kindTone } from "./resource-kind";

import styles from "./resource-kind.module.css";

const glyphs: Record<ResourceKind, { name?: IconName; icon?: LucideIcon }> = {
  folder: { name: "folder" },
  secret: { name: "key" },
  import: { icon: ImportIcon },
  dynamic: { icon: FingerprintIcon },
  rotation: { name: "sync" },
  honey: { name: "honey" },
  proxy: { name: "proxy" }
};

export type KindOverlay = "rotation" | "honey";

export function ResourceKindIcon({
  kind,
  overlay,
  size,
  label
}: {
  kind: ResourceKind;
  overlay?: KindOverlay;
  size?: number | string;
  label?: string;
}) {
  const glyph = <Icon {...glyphs[kind]} size={size} label={label} {...kindTone(kind)} />;
  if (!overlay) return glyph;
  return (
    <span className={styles.overlay}>
      {glyph}
      <span className={styles.overlayMark}>
        <Icon {...glyphs[overlay]} size={10} {...kindTone(overlay)} />
      </span>
    </span>
  );
}
