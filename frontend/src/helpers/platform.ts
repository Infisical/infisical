export const isInfisicalCloud = () =>
  typeof window !== "undefined" &&
  (window.location.origin.includes("https://app.infisical.com") ||
    window.location.origin.includes("https://us.infisical.com") ||
    window.location.origin.includes("https://eu.infisical.com") ||
    window.location.origin.includes("https://gamma.infisical.com"));
