import * as React from "react";
import { cn } from "@infisical/cipher/lib/utils";
import { useScheme } from "@infisical/cipher/scope";
import { Icon } from "@infisical/cipher/ui/icon";

import styles from "./provider-icon.module.css";

const providerIconVariants: Record<string, { onLight?: string; onDark?: string }> = {
  "Amazon Web Services.png": { onLight: "Amazon Web Services.on-light.png" },
  "Ansible.png": { onLight: "Ansible.on-light.png" },
  "Anthropic.png": { onDark: "Anthropic.on-dark.svg" },
  "DatadogWhite.png": { onLight: "Datadog.png" },
  "Daytona.png": { onLight: "Daytona.on-light.png" },
  "Django.png": { onLight: "Django.on-light.png" },
  "EnvKey.png": { onDark: "EnvKey.on-dark.png" },
  "Express.png": { onLight: "Express.on-light.png" },
  "Fiber.png": { onLight: "Fiber.on-light.png" },
  "GitHub.png": { onLight: "GitHub.on-light.png" },
  "Gradle.png": { onLight: "Gradle.on-light.png" },
  "Infisical.png": { onLight: "Infisical.on-light.png" },
  "Kafka.png": { onLight: "Kafka.on-light.png" },
  "Laravel Forge.png": { onLight: "Laravel Forge.on-light.png" },
  "Next.js.png": { onLight: "Next.js.on-light.png" },
  "Nutanix.png": { onLight: "Nutanix.on-light.png" },
  "Okta.png": { onLight: "Okta.on-light.png" },
  "OpenAI.png": { onDark: "OpenAIWhite.png" },
  "OpenAIWhite.png": { onLight: "OpenAI.png" },
  "OpenCode.svg": { onDark: "OpenCode.on-dark.svg" },
  "PlanetScale.png": { onLight: "PlanetScale.on-light.png" },
  "Railway.png": { onLight: "Railway.on-light.png" },
  "Redfish.png": { onLight: "Redfish.on-light.png" },
  "Remix.png": { onLight: "Remix.on-light.png" },
  "Sentry.svg": { onLight: "Sentry.on-light.svg" },
  "Spacelift.png": { onLight: "Spacelift.on-light.png" },
  "SSH.png": { onLight: "SSH.on-light.png" },
  "TOTP.png": { onLight: "TOTP.on-light.png" },
  "UltraDNS.png": { onLight: "UltraDNS.on-light.png" },
  "Vault.png": { onDark: "Vault.on-dark.png" },
  "Vercel.png": { onLight: "Vercel.on-light.png" }
};

const PLATE_ICONS = new Set<string>([
  "Ab Initio.png",
  "Amazon ECS.png",
  "AWS Lambda.png",
  "Camunda.png",
  "Checkly.png",
  "CircleCI.png",
  "DotNet.png",
  "Heroku.png",
  "Imperva.png",
  "incident.io.png",
  "NetScaler.png",
  "Ona.png",
  "OVH.png",
  "Portainer.png",
  "SentinelOne.png",
  "Windows.png",
  "Zabbix.png"
]);

export const providerIconPath = (icon: string, theme: "light" | "dark") => {
  const variants = providerIconVariants[icon];
  const variant = theme === "light" ? variants?.onLight : variants?.onDark;
  return `/images/integrations/${variant ?? icon}`;
};

export function ProviderIcon({
  icon,
  alt,
  size = "md",
  className,
  onError,
  ref,
  ...props
}: Omit<React.ComponentPropsWithoutRef<"img">, "alt" | "src" | "width" | "height"> & {
  icon: string;
  alt: string;
  size?: "sm" | "md" | "lg" | "xl" | "fill";
  ref?: React.Ref<HTMLImageElement>;
}) {
  const src = providerIconPath(icon, useScheme() ?? "light");
  const [failedSrc, setFailedSrc] = React.useState<string>();
  if (failedSrc === src)
    return (
      <span
        role={alt ? "img" : undefined}
        aria-label={alt || undefined}
        aria-hidden={alt ? undefined : true}
        data-slot="provider-icon"
        data-size={size}
        data-fallback=""
        className={cn(styles.icon, styles.fallback, className)}
      >
        <Icon name="apps" />
      </span>
    );
  return (
    <img
      ref={ref}
      {...props}
      src={src}
      alt={alt}
      data-slot="provider-icon"
      data-size={size}
      data-plate={PLATE_ICONS.has(icon) ? "" : undefined}
      className={cn(styles.icon, className)}
      onError={(event) => {
        setFailedSrc(src);
        onError?.(event);
      }}
    />
  );
}
