import { beforeAll, describe, expect, test, vi } from "vitest";

import { MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { TMfaFactorService } from "../services/mfa-factors/service";
import { TPasskeyService } from "../services/passkeys/service";
import { TSignInMfaService } from "../services/sign-in-mfa/service";
import { arrangeMfa } from "../testing/arrange-mfa";
import { registerSignInMfaRouter } from "./sign-in-mfa-router";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

type THandler = (req: { mfa: { userId: string } }) => Promise<unknown>;

const getHandler = async (mfaFactorService: TMfaFactorService, method: string, url: string) => {
  const routes: { method: string; url: string; handler: THandler }[] = [];
  await registerSignInMfaRouter(
    {
      decorateRequest: vi.fn(),
      addHook: vi.fn(),
      route: (route: (typeof routes)[number]) => routes.push(route)
    } as never,
    {
      signInMfaService: {} as TSignInMfaService,
      mfaFactorService,
      passkeyService: {} as TPasskeyService,
      secureCookies: false
    }
  );
  const route = routes.find((candidate) => candidate.method === method && candidate.url === url);
  if (!route) throw new Error(`${method} ${url} is not registered`);
  return route.handler;
};

describe("GET /mfa/check/totp", () => {
  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
  });

  test("answers not verified for a user with no authenticator, as the domain reports it", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();
    const handler = await getHandler(mfaFactorService, "GET", "/mfa/check/totp");

    await expect(handler({ mfa: { userId: user.id } })).resolves.toEqual({ isVerified: false });
  });

  test("answers not verified for an authenticator that was never confirmed", async () => {
    const { mfaFactorService, addUser } = arrangeMfa();
    const user = addUser();
    await mfaFactorService.registerTotp(user.id);
    const handler = await getHandler(mfaFactorService, "GET", "/mfa/check/totp");

    await expect(handler({ mfa: { userId: user.id } })).resolves.toEqual({ isVerified: false });
  });

  test("answers verified for a confirmed authenticator", async () => {
    const { mfaFactorService, addUser, addTotp } = arrangeMfa();
    const user = addUser();
    await addTotp(user.id);
    const handler = await getHandler(mfaFactorService, "GET", "/mfa/check/totp");

    await expect(handler({ mfa: { userId: user.id } })).resolves.toEqual({ isVerified: true });
  });

  test("does not hide an unexpected failure", async () => {
    const failure = new Error("database is down");
    const handler = await getHandler(
      { getTotpConfig: vi.fn().mockRejectedValue(failure) } as unknown as TMfaFactorService,
      "GET",
      "/mfa/check/totp"
    );

    await expect(handler({ mfa: { userId: "user-1" } })).rejects.toBe(failure);
  });
});

describe("GET /mfa/methods", () => {
  beforeAll(async () => {
    process.env.FIPS_ENABLED = "false";
    await crypto.initialize(async () => null);
  });

  const mfaRequest = (userId: string) =>
    ({
      mfa: {
        userId,
        user: { id: userId, email: "user@example.com", selectedMfaMethod: MfaMethod.TOTP },
        allowedMfaMethods: [MfaMethod.TOTP]
      }
    }) as never;

  test("offers a recovery code to an account that has codes with its own MFA setting off", async () => {
    const { mfaFactorService, userStore, addUser, addTotp } = arrangeMfa();
    const user = addUser();
    await addTotp(user.id);
    await mfaFactorService.activateMfa({ userId: user.id, selectedMfaMethod: MfaMethod.TOTP });
    const stored = await userStore.findById(user.id);
    stored!.disableMfa();
    await userStore.saveMfaEnabled(stored!);
    const handler = await getHandler(mfaFactorService, "GET", "/mfa/methods");

    await expect(handler(mfaRequest(user.id))).resolves.toEqual({
      challengeMethod: MfaMethod.TOTP,
      usableMethods: [MfaMethod.TOTP],
      enrollableMethods: [],
      hasRecoveryCodes: true
    });
  });

  test("does not offer a recovery code to an account without codes", async () => {
    const { mfaFactorService, addUser, addTotp } = arrangeMfa();
    const user = addUser();
    await addTotp(user.id);
    const handler = await getHandler(mfaFactorService, "GET", "/mfa/methods");

    await expect(handler(mfaRequest(user.id))).resolves.toMatchObject({ hasRecoveryCodes: false });
  });
});
