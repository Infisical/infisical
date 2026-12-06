import { type AnyRouter, redirect } from "@tanstack/react-router";

import { canPreviewV4States, isV4AppEnabled } from "./v4AppFlag";

export type V4Readiness = "full" | "partial" | "none";

declare module "@tanstack/react-router" {
  interface StaticDataRouteOption {
    readiness?: V4Readiness;
    missing?: string[];
    v3Alias?: boolean;
    classicHref?: (v3Href: string) => string;
  }
}

type BridgeMatch = {
  routeId: string;
  globalNotFound?: boolean;
  staticData?: { readiness?: V4Readiness; v3Alias?: boolean };
};

const V4_PREFIX = "/v4";
const CLASSIC_KEY = "v4-classic-paths";

let bridgeRouter: AnyRouter | undefined;

export const registerV4BridgeRouter = (router: AnyRouter) => {
  bridgeRouter = router;
};

const pathOf = (href: string) => href.split(/[?#]/)[0].replace(/(.)\/$/, "$1");

const matchesOf = (pathname: string): readonly BridgeMatch[] =>
  bridgeRouter ? bridgeRouter.matchRoutes(pathname, {}) : [];

export const v4Readiness = (matches: readonly BridgeMatch[]): V4Readiness => {
  const leaf = matches.at(-1);
  if (!leaf || leaf.routeId.endsWith("/$") || matches.some((match) => match.globalNotFound))
    return "none";
  return leaf.staticData?.readiness ?? "none";
};

export const isV4Href = (href: string) => /^\/v4(?:[/?#]|$)/.test(href);

export const toV3Href = (href: string) =>
  isV4Href(href) ? href.slice(V4_PREFIX.length) || "/" : href;

export const v4ReadinessOf = (v4Href: string) => v4Readiness(matchesOf(pathOf(v4Href)));

export const hasV4Page = (v4Href: string) => v4ReadinessOf(v4Href) !== "none";

export const hasV3Page = (v3Href: string) => {
  const matches = matchesOf(pathOf(v3Href));
  return matches.length > 0 && !matches.some((match) => match.globalNotFound);
};

export const toV4Href = (href: string) =>
  !isV4Href(href) && hasV4Page(`${V4_PREFIX}${href}`) ? `${V4_PREFIX}${href}` : href;

export const resolveV4Href = (href: string) =>
  isV4Href(href) && !hasV4Page(href) ? toV3Href(href) : href;

const classicPaths = (): string[] => {
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(CLASSIC_KEY) ?? "[]");
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
};

export const keepInClassic = (v3Href: string) => {
  try {
    window.sessionStorage.setItem(
      CLASSIC_KEY,
      JSON.stringify([...new Set([...classicPaths(), pathOf(v3Href)])])
    );
    return true;
  } catch {
    return false;
  }
};

// Signed-out and sign-in flows stay on v3 for everyone until v4 launches.
const V3_ONLY_ROUTES = [
  "/v4/_v4-auth",
  "/v4/_v4-public",
  "/v4/password-setup",
  "/v4/mfa-session",
  "/v4/cli-redirect",
  "/v4/organization/oauth-consent",
  "/v4/organizations/none",
  "/v4/organizations/onboarding"
];

const isV3OnlyRoute = (matches: readonly BridgeMatch[]) =>
  matches.some(({ routeId }) =>
    V3_ONLY_ROUTES.some((id) => routeId === id || routeId.startsWith(`${id}/`))
  );

const DEMO_PATH = /^\/v4\/organizations\/demo(?:\/|$)/;

const decodeSegment = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

const normalizedPath = (pathname: string) =>
  pathname
    .replace(/\/{2,}/g, "/")
    .split("/")
    .map(decodeSegment)
    .join("/")
    .toLowerCase();

const isDemoPreview = (pathname: string, search: Record<string, unknown>) =>
  Boolean(search.preview) ||
  search.demo === true ||
  search.demo === "true" ||
  search.org === "demo" ||
  DEMO_PATH.test(normalizedPath(pathname));

export const classicHrefOf = (v4Href: string) => {
  const v3Href = toV3Href(v4Href);
  return hasV3Page(v3Href) ? v3Href : "/";
};

export const leaveV4WhenOff = (location: {
  pathname: string;
  href: string;
  search: Record<string, unknown>;
}) => {
  if (isDemoPreview(location.pathname, location.search)) {
    if (canPreviewV4States()) return;
    throw redirect({ href: "/", replace: true });
  }
  if (!isV3OnlyRoute(matchesOf(pathOf(location.pathname))) && isV4AppEnabled()) return;
  throw redirect({ href: classicHrefOf(location.href), replace: true });
};

export const handoffToV4 = (location: { pathname: string; href: string }) => {
  if (!isV4AppEnabled()) return;
  if (isV3OnlyRoute(matchesOf(pathOf(`${V4_PREFIX}${location.pathname}`)))) return;
  if (matchesOf(pathOf(location.pathname)).at(-1)?.staticData?.v3Alias) return;
  if (classicPaths().includes(pathOf(location.pathname))) return;
  if (!hasV4Page(`${V4_PREFIX}${location.pathname}`)) return;
  throw redirect({ href: `${V4_PREFIX}${location.href}`, replace: true });
};
