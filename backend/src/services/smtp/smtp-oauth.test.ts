import net from "node:net";

import { AxiosError, AxiosResponse } from "axios";
import { createTransport } from "nodemailer";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  createSmtpOAuthProvisionCallback,
  createSmtpOAuthTokenFetcher,
  TSmtpOAuthRefreshTokenStore
} from "./smtp-oauth";

const { mockedPost } = vi.hoisted(() => ({
  mockedPost: vi.fn<(url: string, body: string, config: object) => Promise<unknown>>()
}));

vi.mock("@app/lib/config/request", () => ({ request: { post: mockedPost } }));

const TOKEN_URL = "https://login.example.com/tenant-1/oauth2/v2.0/token";

const sentParams = (call = 0) => Object.fromEntries(new URLSearchParams(mockedPost.mock.calls[call][1]));

const upstreamError = (status: number, data: unknown) =>
  new AxiosError(
    `Request failed with status code ${status}`,
    "ERR_BAD_REQUEST",
    { data: "client_secret=s3cret" } as never,
    undefined,
    { status, data, statusText: "", headers: {}, config: {} } as AxiosResponse
  );

const inMemoryRefreshTokens = (): TSmtpOAuthRefreshTokenStore => {
  let newest: string | undefined;
  return {
    exchange: async (seed, exchangeFn) => {
      const { value, nextRefreshToken } = await exchangeFn(newest ?? seed.refreshToken);
      newest = nextRefreshToken ?? newest;
      return value;
    }
  };
};

const tokenFetcher = (cfg: Parameters<typeof createSmtpOAuthTokenFetcher>[0]) =>
  createSmtpOAuthTokenFetcher(cfg, inMemoryRefreshTokens());

beforeEach(() => {
  mockedPost.mockReset();
});

describe("createSmtpOAuthTokenFetcher", () => {
  test("uses the client credentials grant when there is no refresh token", async () => {
    mockedPost.mockResolvedValue({ data: { access_token: "at-1", expires_in: 3600 } });
    const before = Date.now();

    const token = await tokenFetcher({
      tokenUrl: TOKEN_URL,
      clientId: "client-1",
      clientSecret: "s3cret",
      scope: "https://outlook.office365.com/.default"
    })();

    expect(mockedPost.mock.calls[0][0]).toBe(TOKEN_URL);
    expect(sentParams()).toEqual({
      grant_type: "client_credentials",
      client_id: "client-1",
      client_secret: "s3cret",
      scope: "https://outlook.office365.com/.default"
    });
    expect(token.accessToken).toBe("at-1");
    expect(token.expiresAt).toBeGreaterThanOrEqual(before + 3540_000);
    expect(token.expiresAt).toBeLessThanOrEqual(Date.now() + 3540_000);
  });

  test("uses the refresh token grant and keeps a rotated refresh token", async () => {
    mockedPost
      .mockResolvedValueOnce({ data: { access_token: "at-1", refresh_token: "rt-2" } })
      .mockResolvedValueOnce({ data: { access_token: "at-2" } });
    const fetchToken = tokenFetcher({ tokenUrl: TOKEN_URL, clientId: "client-1", refreshToken: "rt-1" });

    const first = await fetchToken();
    await fetchToken();

    expect(sentParams(0)).toEqual({ grant_type: "refresh_token", client_id: "client-1", refresh_token: "rt-1" });
    expect(sentParams(1).refresh_token).toBe("rt-2");
    expect(first.expiresAt).toBe(0);
  });

  test("reports the provider's error without the request body", async () => {
    mockedPost.mockRejectedValue(
      upstreamError(401, { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret." })
    );

    const err = await tokenFetcher({
      tokenUrl: TOKEN_URL,
      clientId: "client-1",
      clientSecret: "s3cret"
    })().catch((e: Error) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(AxiosError);
    expect((err as Error).message).toBe(
      "SMTP OAuth token request to login.example.com failed with status 401: invalid_client: AADSTS7000215: Invalid client secret."
    );
    expect(JSON.stringify(err, Object.getOwnPropertyNames(err))).not.toContain("s3cret");
  });

  test("redacts a credential the provider echoes back, raw or encoded", async () => {
    mockedPost.mockRejectedValue(
      upstreamError(400, {
        error: "invalid_grant",
        error_description: "refresh token rt/1+a is revoked (rt%2F1%2Ba), secret s3cret& was s3cret%26"
      })
    );

    const err = await tokenFetcher({
      tokenUrl: TOKEN_URL,
      clientId: "client-1",
      clientSecret: "s3cret&",
      refreshToken: "rt/1+a"
    })().catch((e: Error) => e);

    expect((err as Error).message).toBe(
      "SMTP OAuth token request to login.example.com failed with status 400: invalid_grant: refresh token [redacted] is revoked ([redacted]), secret [redacted] was [redacted]"
    );
  });

  test("rejects a response with no access token", async () => {
    mockedPost.mockResolvedValue({ data: { token_type: "Bearer" } });

    await expect(tokenFetcher({ tokenUrl: TOKEN_URL, clientId: "client-1", clientSecret: "s3cret" })()).rejects.toThrow(
      "SMTP OAuth token request to login.example.com failed: the response did not contain an access token."
    );
  });
});

describe("nodemailer XOAUTH2 login", () => {
  let server: net.Server;
  let port: number;
  let authCommands: string[];
  let acceptedToken: string;

  beforeEach(async () => {
    authCommands = [];
    server = net.createServer((socket) => {
      let awaitingErrorAck = false;
      socket.write("220 fake ESMTP\r\n");
      socket.on("data", (chunk) => {
        chunk
          .toString()
          .split("\r\n")
          .slice(0, -1)
          .forEach((line) => {
            if (awaitingErrorAck) {
              awaitingErrorAck = false;
              socket.write("535 5.7.3 Authentication unsuccessful\r\n");
            } else if (line.startsWith("EHLO")) {
              socket.write("250-fake\r\n250 AUTH XOAUTH2\r\n");
            } else if (line.startsWith("AUTH XOAUTH2 ")) {
              const decoded = Buffer.from(line.slice("AUTH XOAUTH2 ".length), "base64").toString();
              authCommands.push(decoded);
              if (decoded === `user=mailer@example.com\x01auth=Bearer ${acceptedToken}\x01\x01`) {
                socket.write("235 2.7.0 Authentication successful\r\n");
              } else {
                awaitingErrorAck = true;
                socket.write(`334 ${Buffer.from('{"status":"401"}').toString("base64")}\r\n`);
              }
            } else if (line.startsWith("QUIT")) {
              socket.end("221 bye\r\n");
            } else {
              socket.write("250 OK\r\n");
            }
          });
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    port = (server.address() as net.AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
    });
  });

  const transport = () => {
    const smtp = createTransport({
      host: "127.0.0.1",
      port,
      ignoreTLS: true,
      auth: { type: "OAuth2", user: "mailer@example.com" }
    });
    smtp.set(
      "oauth2_provision_cb",
      createSmtpOAuthProvisionCallback(
        { tokenUrl: TOKEN_URL, clientId: "client-1", clientSecret: "s3cret" },
        inMemoryRefreshTokens()
      )
    );
    return smtp;
  };

  test("signs in with the fetched token and reuses it until it expires", async () => {
    acceptedToken = "at-1";
    mockedPost.mockResolvedValue({ data: { access_token: "at-1", expires_in: 3600 } });
    const smtp = transport();

    await smtp.verify();
    await smtp.verify();

    expect(authCommands).toHaveLength(2);
    expect(mockedPost).toHaveBeenCalledTimes(1);
  });

  test("fetches a new token once when the server rejects the cached one", async () => {
    acceptedToken = "at-2";
    mockedPost
      .mockResolvedValueOnce({ data: { access_token: "at-1", expires_in: 3600 } })
      .mockResolvedValueOnce({ data: { access_token: "at-2", expires_in: 3600 } });

    await transport().verify();

    expect(authCommands.map((cmd) => cmd.split("\x01")[1])).toEqual(["auth=Bearer at-1", "auth=Bearer at-2"]);
  });

  test("fails the login with the token endpoint's error", async () => {
    mockedPost.mockRejectedValue(upstreamError(400, { error: "invalid_scope" }));

    await expect(transport().verify()).rejects.toThrow(
      "SMTP OAuth token request to login.example.com failed with status 400: invalid_scope"
    );
    expect(authCommands).toHaveLength(0);
  });
});
