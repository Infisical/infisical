// The infisical.com consent banner (c15t), also shown on the app's login and signup pages, stores the visitor's
// answer in this cookie on `.infisical.com`, as `c.necessary:1,c.marketing:1,i.t:...`. A category is listed only
// when granted, and the cookie only exists once the visitor has answered. Keep the parsing in step with
// `parseMarketingConsent` in the backend.
export const CONSENT_COOKIE_NAME = "c15t";
const MAX_CONSENT_COOKIE_LENGTH = 4096;

export type TConsentCookie = {
  answered: boolean;
  marketing: boolean;
  measurement: boolean;
};

export const readConsentCookie = (): TConsentCookie => {
  const none = { answered: false, marketing: false, measurement: false };
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${CONSENT_COOKIE_NAME}=([^;]*)`));
  if (!match?.[1] || match[1].length > MAX_CONSENT_COOKIE_LENGTH) return none;

  const categories = match[1]
    .split(",")
    .map((pair) => pair.split(":"))
    .filter(([key]) => key.startsWith("c."));
  if (!categories.length) return none;

  const isGranted = (name: string) =>
    categories.some(([key, value]) => key === `c.${name}` && value === "1");
  return {
    answered: true,
    marketing: isGranted("marketing"),
    measurement: isGranted("measurement")
  };
};
