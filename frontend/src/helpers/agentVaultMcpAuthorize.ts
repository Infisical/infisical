import { z } from "zod";

// The router JSON-parses every query value, so a state of "1e5" arrives as 100000 and "true" as a boolean. The app's
// OAuth fields are accepted as anything so the page always loads, and are read as text with readMcpAuthorizeOauth.
// Never .catch() them: a field the schema drops makes the router rewrite the address bar without it.
export const McpAuthorizeOauthSearchSchema = z.object({
  response_type: z.unknown().optional(),
  client_id: z.unknown().optional(),
  redirect_uri: z.unknown().optional(),
  state: z.unknown().optional(),
  code_challenge: z.unknown().optional(),
  code_challenge_method: z.unknown().optional(),
  scope: z.unknown().optional(),
  resource: z.unknown().optional()
});

type TOauthField = keyof typeof McpAuthorizeOauthSearchSchema.shape;

export type TMcpAuthorizeOauth = Partial<Record<TOauthField, string>>;

type TRouterLocation = { pathname: string; searchStr: string; href: string };

// The router rebuilds its location's query from the parsed values too, so the text comes from the address bar
// whenever it shows this location.
const isAddressBar = (location: Pick<TRouterLocation, "pathname">) =>
  window.location.pathname === location.pathname;

const rawQuery = (location: Pick<TRouterLocation, "pathname" | "searchStr">) =>
  new URLSearchParams(isAddressBar(location) ? window.location.search : location.searchStr);

export const readMcpAuthorizeOauth = (
  location: Pick<TRouterLocation, "pathname" | "searchStr">
): TMcpAuthorizeOauth => {
  const query = rawQuery(location);
  const oauth: TMcpAuthorizeOauth = {};
  (Object.keys(McpAuthorizeOauthSearchSchema.shape) as TOauthField[]).forEach((field) => {
    const value = query.get(field);
    if (value !== null) oauth[field] = value;
  });
  return oauth;
};

export const mcpAuthorizeRawHref = (location: TRouterLocation) =>
  isAddressBar(location)
    ? `${location.pathname}${window.location.search}${window.location.hash}`
    : location.href;

// Set through the browser history rather than router navigation, which would re-encode the app's values.
export const mcpAuthorizeHrefWithOrg = (
  location: Pick<TRouterLocation, "pathname" | "searchStr">,
  orgId: string
) => {
  const query = rawQuery(location);
  query.set("orgId", orgId);
  return `${location.pathname}?${query.toString()}`;
};

type TApprovalServiceOrderInput = {
  id: string;
  name: string;
  needsPersonalSetup: boolean;
  personalValuesSet: boolean;
};

const needsConnect = (service: TApprovalServiceOrderInput) =>
  service.needsPersonalSetup && !service.personalValuesSet;

// Services the member still has to connect lead, so a long list never hides them. The order is fixed from the first
// list the page shows: connecting a service refetches the list, and re-sorting then would move the row just clicked.
export const orderApprovalServices = <T extends TApprovalServiceOrderInput>(
  services: T[],
  firstOrder: Map<string, number> | null
): { services: T[]; order: Map<string, number> } => {
  const ranked = [...services].sort(
    (a, b) => Number(needsConnect(b)) - Number(needsConnect(a)) || a.name.localeCompare(b.name)
  );
  const order = firstOrder ?? new Map(ranked.map((service, index) => [service.id, index]));
  return {
    services: ranked.sort(
      (a, b) =>
        (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER)
    ),
    order
  };
};
