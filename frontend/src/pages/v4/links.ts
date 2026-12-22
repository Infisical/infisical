import { useNavigate, useRouterState } from "@tanstack/react-router";

export const v4Path = <const P extends string>(path: P) => path;

export const orgHref = (orgId: string, path = "") => `/organizations/${orgId}${path}`;

export const certificateHref = (
  orgId: string,
  certificateId: string,
  { applicationName }: { applicationName?: string } = {}
) =>
  orgHref(
    orgId,
    applicationName
      ? `/cert-manager/applications/${encodeURIComponent(applicationName)}/certificates/${certificateId}`
      : `/cert-manager/certificates/${certificateId}`
  );

export const useGo = () => {
  const navigate = useNavigate();
  const scenario = useRouterState({
    select: (state) => (state.location.search as { scenario?: unknown }).scenario
  });
  const withScenario = (href: string) => {
    if (typeof scenario !== "string" || /[?&]scenario=/.test(href)) return href;
    return `${href}${href.includes("?") ? "&" : "?"}scenario=${encodeURIComponent(scenario)}`;
  };
  const go = (href: string) => navigate({ href: withScenario(href) });
  const link = (href?: string) => {
    const [path, query] = href ? withScenario(href).split("?") : [];
    return {
      to: path as never,
      search: (query ? Object.fromEntries(new URLSearchParams(query)) : undefined) as never,
      disabled: !href
    };
  };
  return Object.assign(go, { link });
};
