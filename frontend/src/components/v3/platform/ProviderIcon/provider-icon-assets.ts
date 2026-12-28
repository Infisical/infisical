import { type ResolvedTheme } from "@app/context/ThemeContext";

type ProviderIconVariants = {
  onLight?: string;
  onDark?: string;
};

export const PROVIDER_ICON_VARIANTS: Record<string, ProviderIconVariants> = {
  "Amazon Web Services.png": { onLight: "Amazon Web Services.on-light.png" },
  "Ansible.png": { onLight: "Ansible.on-light.png" },
  "Anthropic.png": { onDark: "Anthropic.on-dark.svg" },
  "DatadogWhite.png": { onLight: "Datadog.png" },
  "Daytona.png": { onLight: "Daytona.on-light.png" },
  "Deno.svg": { onDark: "Deno.on-dark.svg" },
  "Django.png": { onLight: "Django.on-light.png" },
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
  "PlanetScale.png": { onLight: "PlanetScale.on-light.png" },
  "Railway.png": { onLight: "Railway.on-light.png" },
  "Redfish.png": { onLight: "Redfish.on-light.png" },
  "Remix.png": { onLight: "Remix.on-light.png" },
  "Spacelift.png": { onLight: "Spacelift.on-light.png" },
  "SSH.png": { onLight: "SSH.on-light.png" },
  "UltraDNS.png": { onLight: "UltraDNS.on-light.png" },
  "Vercel.png": { onLight: "Vercel.on-light.png" }
};

export const getProviderIconPath = (icon: string, theme: ResolvedTheme) => {
  const variants = PROVIDER_ICON_VARIANTS[icon];
  const variant = theme === "light" ? variants?.onLight : variants?.onDark;
  return `/images/integrations/${variant ?? icon}`;
};
