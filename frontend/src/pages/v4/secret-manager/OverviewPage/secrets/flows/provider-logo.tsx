import { useState } from "react";
import { useScheme } from "@infisical/cipher/scope";
import { Icon } from "@infisical/cipher/ui/icon";

import { providerIconPath } from "@app/pages/v4/components/provider-icon";

import styles from "./flows.module.css";

export function ProviderLogo({ image, size = 20 }: { image?: string; size?: number }) {
  const theme = useScheme() ?? "light";
  const [failed, setFailed] = useState<string[]>([]);
  const candidates = image
    ? [providerIconPath(image, theme), `/images/integrations/${image}`].filter(
        (src, index, all) => all.indexOf(src) === index && !failed.includes(src)
      )
    : [];
  if (!candidates.length) return <Icon name="globe" size={size} />;
  return (
    <img
      src={candidates[0]}
      alt=""
      width={size}
      height={size}
      className={styles.logo}
      onError={() => setFailed((current) => [...current, candidates[0]])}
    />
  );
}
