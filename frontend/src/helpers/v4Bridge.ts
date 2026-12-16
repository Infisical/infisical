import { type AnyRouter, redirect } from "@tanstack/react-router";

import { canPreviewV4States, isV4AppEnabled, isV4Enforced } from "./v4AppFlag";

export type V4Readiness = "full" | "partial" | "none";

declare module "@tanstack/react-router" {
  interface StaticDataRouteOption {
    readiness?: V4Readiness;
    missing?: string[];
    v3Alias?: boolean;
  }
}

type BridgeMatch = {
  routeId: string;
  globalNotFound?: boolean;
  staticData?: { readiness?: V4Readiness; v3Alias?: boolean };
};

const V4_PREFIX = "/v4";

let bridgeRouter: AnyRouter | undefined;

const pathOf = (href: string) => href.split(/[?#]/)[0].replace(/(.)\/$/, "$1");

export const isV4Href = (href: string) => /^\/v4(?:[/?#]|$)/.test(href);

// Someone v4 is enforced for can still open the Classic view of one page to debug it. The pass
// covers that page for the tab, query and hash changes included, and ends on the next navigation.
const CLASSIC_PASS_KEY = "v4-classic-pass";
const PASS_PENDING = "pending";

const readClassicPass = () => {
  try {
    return window.sessionStorage.getItem(CLASSIC_PASS_KEY);
  } catch {
    return null;
  }
};

const writeClassicPass = (path: string | null) => {
  try {
    if (path === null) window.sessionStorage.removeItem(CLASSIC_PASS_KEY);
    else window.sessionStorage.setItem(CLASSIC_PASS_KEY, path);
  } catch {
    // Without storage the Classic view hands back to v4 at once.
  }
};

export const grantClassicPass = () => writeClassicPass(PASS_PENDING);

export const holdsClassicPass = (pathname: string) => {
  const pass = readClassicPass();
  return pass === PASS_PENDING || (pass !== null && pass === pathOf(pathname));
};

export const registerV4BridgeRouter = (router: AnyRouter) => {
  bridgeRouter = router;
  // Classic pages redirect on the way in (an index to its first tab), so the pass takes the page
  // the navigation settled on.
  router.subscribe("onResolved", ({ toLocation }) => {
    if (readClassicPass() === null) return;
    writeClassicPass(isV4Href(toLocation.pathname) ? null : pathOf(toLocation.pathname));
  });
};

const matchesOf = (pathname: string): readonly BridgeMatch[] =>
  bridgeRouter ? bridgeRouter.matchRoutes(pathname, {}) : [];

export const v4Readiness = (matches: readonly BridgeMatch[]): V4Readiness => {
  const leaf = matches.at(-1);
  if (!leaf || leaf.routeId.endsWith("/$") || matches.some((match) => match.globalNotFound))
    return "none";
  return leaf.staticData?.readiness ?? "none";
};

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
  if (isV4Enforced() && holdsClassicPass(location.pathname)) return;
  writeClassicPass(null);
  if (isV3OnlyRoute(matchesOf(pathOf(`${V4_PREFIX}${location.pathname}`)))) return;
  if (matchesOf(pathOf(location.pathname)).at(-1)?.staticData?.v3Alias) return;
  if (!hasV4Page(`${V4_PREFIX}${location.pathname}`)) return;
  throw redirect({ href: `${V4_PREFIX}${location.href}`, replace: true });
};
