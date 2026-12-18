import Fastify from "fastify";
import { vi } from "vitest";

import { getOAuthCallbackUrl } from "./oauth-callback-url";

const HOST = "infisical.example.com";
const LOGIN_HOST = "login.example.com";
const LOCAL_HOST = "localhost:8080";
const GOOGLE_CALLBACK_PATH = "/api/v1/sso/google";

const config: { SITE_URL?: string; CORS_ALLOWED_ORIGINS?: string[] } = {};

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => config
}));

const configure = (siteUrl: string, corsAllowedOrigins?: string[]) => {
  config.SITE_URL = siteUrl;
  config.CORS_ALLOWED_ORIGINS = corsAllowedOrigins;
};

describe("getOAuthCallbackUrl", () => {
  test("should use https when the request is http and the host is configured only as https", () => {
    // Setup
    configure(`https://${HOST}`);

    // Action
    const url = getOAuthCallbackUrl({ protocol: "http", host: HOST }, GOOGLE_CALLBACK_PATH);

    // Assert
    expect(url).toBe(`https://${HOST}${GOOGLE_CALLBACK_PATH}`);
  });

  test("should keep https when the request is https and SITE_URL names http", () => {
    // Setup
    configure(`http://${HOST}`);

    // Action
    const url = getOAuthCallbackUrl({ protocol: "https", host: HOST }, GOOGLE_CALLBACK_PATH);

    // Assert
    expect(url).toBe(`https://${HOST}${GOOGLE_CALLBACK_PATH}`);
  });

  test("should keep http when the request and the configured origin are http", () => {
    // Setup
    configure(`http://${LOCAL_HOST}`);

    // Action
    const url = getOAuthCallbackUrl({ protocol: "http", host: LOCAL_HOST }, GOOGLE_CALLBACK_PATH);

    // Assert
    expect(url).toBe(`http://${LOCAL_HOST}${GOOGLE_CALLBACK_PATH}`);
  });

  test("should keep http when the host is configured for both http and https", () => {
    // Setup
    configure(`http://${LOCAL_HOST}`, [`https://${LOCAL_HOST}`]);

    // Action
    const url = getOAuthCallbackUrl({ protocol: "http", host: LOCAL_HOST }, GOOGLE_CALLBACK_PATH);

    // Assert
    expect(url).toBe(`http://${LOCAL_HOST}${GOOGLE_CALLBACK_PATH}`);
  });

  test("should keep a non-default port", () => {
    // Setup
    configure(`https://${HOST}:8443`);

    // Action
    const url = getOAuthCallbackUrl({ protocol: "http", host: `${HOST}:8443` }, "");

    // Assert
    expect(url).toBe(`https://${HOST}:8443`);
  });

  test("should use the protocol of the CORS origin the request host matches", () => {
    // Setup
    configure(`http://${HOST}`, [`https://${LOGIN_HOST}`]);

    // Action
    const url = getOAuthCallbackUrl({ protocol: "http", host: LOGIN_HOST }, GOOGLE_CALLBACK_PATH);

    // Assert
    expect(url).toBe(`https://${LOGIN_HOST}${GOOGLE_CALLBACK_PATH}`);
  });

  test("should return null when the host is not configured", () => {
    // Setup
    configure(`https://${HOST}`, [`https://${LOGIN_HOST}`]);

    // Action
    const untrusted = getOAuthCallbackUrl({ protocol: "https", host: "attacker.example.net" }, GOOGLE_CALLBACK_PATH);
    const missing = getOAuthCallbackUrl({ protocol: "https", host: "" }, GOOGLE_CALLBACK_PATH);

    // Assert
    expect(untrusted).toBeNull();
    expect(missing).toBeNull();
  });

  test("should ignore a malformed CORS origin", () => {
    // Setup
    configure(`https://${HOST}`, ["not a url"]);

    // Action
    const url = getOAuthCallbackUrl({ protocol: "http", host: HOST }, "");

    // Assert
    expect(url).toBe(`https://${HOST}`);
  });
});

describe("getOAuthCallbackUrl behind a proxy", () => {
  const callbackUrlFor = async (headers: Record<string, string>) => {
    const app = Fastify({ logger: false, trustProxy: true });
    app.get("/callback-url", async (req) => ({ url: getOAuthCallbackUrl(req, GOOGLE_CALLBACK_PATH) }));
    const res = await app.inject({ method: "GET", url: "/callback-url", headers });
    await app.close();
    return (res.json() as { url: string | null }).url;
  };

  test("should keep https when a TLS-terminating proxy sends no X-Forwarded-Proto", async () => {
    // Setup
    configure(`https://${HOST}`);

    // Action
    const url = await callbackUrlFor({ host: HOST });

    // Assert
    expect(url).toBe(`https://${HOST}${GOOGLE_CALLBACK_PATH}`);
  });

  test("should follow X-Forwarded-Proto https when SITE_URL names http", async () => {
    // Setup
    configure(`http://${HOST}`);

    // Action
    const url = await callbackUrlFor({ host: HOST, "x-forwarded-proto": "https" });

    // Assert
    expect(url).toBe(`https://${HOST}${GOOGLE_CALLBACK_PATH}`);
  });

  test("should return null when X-Forwarded-Host names an unconfigured host", async () => {
    // Setup
    configure(`https://${HOST}`);

    // Action
    const url = await callbackUrlFor({ host: HOST, "x-forwarded-host": "attacker.example.net" });

    // Assert
    expect(url).toBeNull();
  });
});
