import { redirect } from "@tanstack/react-router";

// Prototype: app.infisical.work and agents.infisical.work host the Agent Vault mockups in demo mode.
const PREVIEW_HOST = /^(pr-\d+\.preview\.infisical\.com|(app|agents?)\.infisical\.work)$/;

export const canPreviewV4States = () =>
  import.meta.env.DEV || PREVIEW_HOST.test(window.location.hostname);

export const V4_DEMO_ORG_ID = "demo";

export type V4Mode = "demo" | "live";

export const assertDemoAvailable = () => {
  if (!canPreviewV4States()) throw redirect({ href: "/", replace: true });
};
