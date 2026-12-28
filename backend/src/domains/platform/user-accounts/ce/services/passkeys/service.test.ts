import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { TokenType } from "../../models/one-time-token";
import { MAX_PASSKEYS_PER_USER } from "../../models/webauthn-credential";
import { arrangeMfa } from "../../testing/arrange-mfa";

const verifier = vi.hoisted(() => ({
  verifyRegistrationResponse: vi.fn(),
  verifyAuthenticationResponse: vi.fn()
}));

vi.mock("@simplewebauthn/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@simplewebauthn/server")>()),
  verifyRegistrationResponse: verifier.verifyRegistrationResponse,
  verifyAuthenticationResponse: verifier.verifyAuthenticationResponse
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

beforeEach(() => {
  verifier.verifyRegistrationResponse.mockReset();
  verifier.verifyAuthenticationResponse.mockReset();
});

const registrationResponse = {
  id: "new-credential",
  response: { transports: ["internal"] }
} as RegistrationResponseJSON;

const verifiedRegistration = (credentialId = "new-credential") => ({
  verified: true,
  registrationInfo: { credential: { id: credentialId, publicKey: new Uint8Array([1, 2, 3]), counter: 7 } }
});

const authenticationResponse = (id: string) => ({ id }) as AuthenticationResponseJSON;

describe("PasskeyService.generateRegistrationOptions", () => {
  test("offers only ES256 and RS256 and requires a resident, verified credential", async () => {
    // Setup
    const { passkeyService, addUser } = arrangeMfa();
    const user = addUser();

    // Action
    const options = await passkeyService.generateRegistrationOptions(user.id);

    // Assert
    expect(options.pubKeyCredParams.map((param) => param.alg)).toEqual([-7, -257]);
    expect(options.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    expect(options.rp.id).toBe("localhost");
    expect(options.user.name).toBe(user.email);
  });

  test("excludes the passkeys the user already registered", async () => {
    const { passkeyService, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id, 2);

    const options = await passkeyService.generateRegistrationOptions(user.id);

    expect(options.excludeCredentials?.map((credential) => credential.id)).toEqual([
      `credential-${user.id}-0`,
      `credential-${user.id}-1`
    ]);
  });

  test("refuses an unknown user", async () => {
    const { passkeyService } = arrangeMfa();

    await expect(passkeyService.generateRegistrationOptions("missing")).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test("refuses to start a registration once the user has the maximum of passkeys", async () => {
    const { passkeyService, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id, MAX_PASSKEYS_PER_USER);

    await expect(passkeyService.generateRegistrationOptions(user.id)).rejects.toMatchObject({
      name: "ResourceLimitExceeded"
    });
  });
});

describe("PasskeyService.verifyRegistration", () => {
  test("stores the verified credential under the given name and spends the challenge", async () => {
    // Setup
    const { passkeyService, webAuthnCredentialStore, addUser } = arrangeMfa();
    const user = addUser();
    const options = await passkeyService.generateRegistrationOptions(user.id);
    verifier.verifyRegistrationResponse.mockResolvedValue(verifiedRegistration());

    // Action
    const result = await passkeyService.verifyRegistration({
      userId: user.id,
      registrationResponse,
      name: "Laptop"
    });

    // Assert
    expect(result).toEqual({ credentialId: "new-credential", name: "Laptop" });
    expect(verifier.verifyRegistrationResponse).toHaveBeenCalledWith(
      expect.objectContaining({ expectedChallenge: options.challenge, requireUserVerification: true })
    );
    const [stored] = await webAuthnCredentialStore.listByUser(user.id);
    expect(stored.toJSON()).toMatchObject({
      credentialId: "new-credential",
      publicKey: Buffer.from([1, 2, 3]).toString("base64url"),
      counter: 7,
      transports: ["internal"]
    });
    await expect(passkeyService.verifyRegistration({ userId: user.id, registrationResponse })).rejects.toThrow(
      /Challenge not found or expired/
    );
  });

  test("names an unnamed passkey Passkey", async () => {
    const { passkeyService, addUser } = arrangeMfa();
    const user = addUser();
    await passkeyService.generateRegistrationOptions(user.id);
    verifier.verifyRegistrationResponse.mockResolvedValue(verifiedRegistration());

    await expect(passkeyService.verifyRegistration({ userId: user.id, registrationResponse })).resolves.toMatchObject({
      name: "Passkey"
    });
  });

  test("refuses without a pending challenge", async () => {
    const { passkeyService, addUser } = arrangeMfa();
    const user = addUser();

    await expect(passkeyService.verifyRegistration({ userId: user.id, registrationResponse })).rejects.toBeInstanceOf(
      RuleViolationError
    );
    expect(verifier.verifyRegistrationResponse).not.toHaveBeenCalled();
  });

  test("a failed verification spends the challenge and stores nothing", async () => {
    // Setup
    const { passkeyService, webAuthnCredentialStore, addUser } = arrangeMfa();
    const user = addUser();
    await passkeyService.generateRegistrationOptions(user.id);
    verifier.verifyRegistrationResponse.mockRejectedValue(new Error("Unexpected origin"));

    // Action
    const error = await passkeyService
      .verifyRegistration({ userId: user.id, registrationResponse })
      .catch((err: unknown) => err);

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect((error as RuleViolationError).message).toBe("Registration verification failed: Unexpected origin");
    expect(await webAuthnCredentialStore.listByUser(user.id)).toHaveLength(0);
    await expect(passkeyService.verifyRegistration({ userId: user.id, registrationResponse })).rejects.toThrow(
      /Challenge not found or expired/
    );
  });

  test("an unverified result is refused", async () => {
    const { passkeyService, addUser } = arrangeMfa();
    const user = addUser();
    await passkeyService.generateRegistrationOptions(user.id);
    verifier.verifyRegistrationResponse.mockResolvedValue({ verified: false });

    await expect(passkeyService.verifyRegistration({ userId: user.id, registrationResponse })).rejects.toThrow(
      "Registration verification failed"
    );
  });

  test("refuses a credential that is already registered", async () => {
    const { passkeyService, webAuthnCredentialStore, addUser } = arrangeMfa();
    const owner = addUser();
    const user = addUser();
    await webAuthnCredentialStore.insert({
      userId: owner.id,
      credentialId: "new-credential",
      publicKey: "key",
      counter: 0,
      transports: null,
      name: "Taken"
    });
    await passkeyService.generateRegistrationOptions(user.id);
    verifier.verifyRegistrationResponse.mockResolvedValue(verifiedRegistration());

    await expect(passkeyService.verifyRegistration({ userId: user.id, registrationResponse })).rejects.toThrow(
      "This credential has already been registered"
    );
  });

  test("refuses a passkey past the per-user cap, on every instance, and stores nothing", async () => {
    // Setup
    const { passkeyService, webAuthnCredentialStore, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id, MAX_PASSKEYS_PER_USER - 1);
    await passkeyService.generateRegistrationOptions(user.id);
    await webAuthnCredentialStore.insert({
      userId: user.id,
      credentialId: "registered-meanwhile",
      publicKey: "key",
      counter: 0,
      transports: null,
      name: "Other tab"
    });
    verifier.verifyRegistrationResponse.mockResolvedValue(verifiedRegistration());

    // Action
    const result = passkeyService.verifyRegistration({ userId: user.id, registrationResponse });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "ResourceLimitExceeded",
      message: `You already have the maximum of ${MAX_PASSKEYS_PER_USER} passkeys. Remove passkeys you no longer use before registering another.`
    });
    expect(await webAuthnCredentialStore.listByUser(user.id)).toHaveLength(MAX_PASSKEYS_PER_USER);
  });

  test("registers a passkey up to the per-user cap", async () => {
    // Setup
    const { passkeyService, webAuthnCredentialStore, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id, MAX_PASSKEYS_PER_USER - 1);
    await passkeyService.generateRegistrationOptions(user.id);
    verifier.verifyRegistrationResponse.mockResolvedValue(verifiedRegistration());

    // Action
    await passkeyService.verifyRegistration({ userId: user.id, registrationResponse });

    // Assert
    expect(await webAuthnCredentialStore.listByUser(user.id)).toHaveLength(MAX_PASSKEYS_PER_USER);
  });
});

describe("PasskeyService authentication", () => {
  test("offers the user's passkeys and requires user verification", async () => {
    const { passkeyService, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id);

    const options = await passkeyService.generateAuthenticationOptions(user.id);

    expect(options.allowCredentials?.map((credential) => credential.id)).toEqual([`credential-${user.id}-0`]);
    expect(options.userVerification).toBe("required");
  });

  test("refuses to start without a passkey", async () => {
    const { passkeyService, addUser } = arrangeMfa();
    const user = addUser();

    await expect(passkeyService.generateAuthenticationOptions(user.id)).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test("a verified assertion records the use and issues a one-time session token", async () => {
    // Setup
    const { passkeyService, webAuthnCredentialStore, oneTimeTokenService, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id);
    const credentialId = `credential-${user.id}-0`;
    await passkeyService.generateAuthenticationOptions(user.id);
    verifier.verifyAuthenticationResponse.mockResolvedValue({ verified: true, authenticationInfo: { newCounter: 5 } });

    // Action
    const result = await passkeyService.verifyAuthentication({
      userId: user.id,
      authenticationResponse: authenticationResponse(credentialId)
    });

    // Assert
    expect(result).toMatchObject({ verified: true, credentialId });
    const stored = await webAuthnCredentialStore.findByCredentialId(credentialId);
    expect(stored?.counter).toBe(5);
    expect(stored?.lastUsedAt).toBeInstanceOf(Date);
    await expect(
      oneTimeTokenService.consume({
        type: TokenType.TOKEN_WEBAUTHN_SESSION,
        userId: user.id,
        code: result.sessionToken
      })
    ).resolves.not.toThrow();
  });

  test("refuses an assertion whose passkey was removed while it was verified, and issues no token", async () => {
    // Setup
    const { passkeyService, webAuthnCredentialStore, oneTimeTokenService, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id);
    const credentialId = `credential-${user.id}-0`;
    await passkeyService.generateAuthenticationOptions(user.id);
    const issue = vi.spyOn(oneTimeTokenService, "issue");
    verifier.verifyAuthenticationResponse.mockImplementation(async () => {
      await webAuthnCredentialStore.delete((await webAuthnCredentialStore.findByCredentialId(credentialId))!);
      return { verified: true, authenticationInfo: { newCounter: 5 } };
    });

    // Action
    const result = passkeyService.verifyAuthentication({
      userId: user.id,
      authenticationResponse: authenticationResponse(credentialId)
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(issue).not.toHaveBeenCalled();
  });

  test("refuses a credential that belongs to another user", async () => {
    const { passkeyService, addUser, addPasskeys } = arrangeMfa();
    const owner = addUser();
    const user = addUser();
    await addPasskeys(owner.id);
    await passkeyService.generateAuthenticationOptions(user.id).catch(() => undefined);

    await expect(
      passkeyService.verifyAuthentication({
        userId: user.id,
        authenticationResponse: authenticationResponse(`credential-${owner.id}-0`)
      })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("refuses an unknown credential and a response without an id", async () => {
    const { passkeyService, addUser } = arrangeMfa();
    const user = addUser();

    await expect(
      passkeyService.verifyAuthentication({ userId: user.id, authenticationResponse: authenticationResponse("nope") })
    ).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(
      passkeyService.verifyAuthentication({ userId: user.id, authenticationResponse: authenticationResponse("") })
    ).rejects.toThrow("Invalid authentication response");
  });

  test("refuses without a pending challenge", async () => {
    const { passkeyService, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id);

    await expect(
      passkeyService.verifyAuthentication({
        userId: user.id,
        authenticationResponse: authenticationResponse(`credential-${user.id}-0`)
      })
    ).rejects.toThrow(/Challenge not found or expired/);
  });

  test("a failed verification spends the challenge, leaves the counter and issues no token", async () => {
    // Setup
    const { passkeyService, webAuthnCredentialStore, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id);
    const credentialId = `credential-${user.id}-0`;
    await passkeyService.generateAuthenticationOptions(user.id);
    verifier.verifyAuthenticationResponse.mockRejectedValue(new Error("Counter went backwards"));

    // Action
    const error = await passkeyService
      .verifyAuthentication({ userId: user.id, authenticationResponse: authenticationResponse(credentialId) })
      .catch((err: unknown) => err);

    // Assert
    expect(error).toBeInstanceOf(RuleViolationError);
    expect((error as RuleViolationError).message).toBe("Authentication verification failed: Counter went backwards");
    expect((await webAuthnCredentialStore.findByCredentialId(credentialId))?.counter).toBe(0);
    await expect(
      passkeyService.verifyAuthentication({
        userId: user.id,
        authenticationResponse: authenticationResponse(credentialId)
      })
    ).rejects.toThrow(/Challenge not found or expired/);
  });
});

describe("PasskeyService.list, rename and remove", () => {
  test("lists the user's passkeys with the instance's FIPS state", async () => {
    const { passkeyService, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id, 2);

    const result = await passkeyService.list(user.id);

    expect(result.fipsEnabled).toBe(false);
    expect(result.credentials.map((credential) => credential.name)).toEqual(["Passkey 0", "Passkey 1"]);
  });

  test("renames a passkey and keeps the name when given an empty one", async () => {
    const { passkeyService, webAuthnCredentialStore, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id);
    const [credential] = await webAuthnCredentialStore.listByUser(user.id);

    await expect(passkeyService.rename({ userId: user.id, id: credential.id, name: "Phone" })).resolves.toMatchObject({
      name: "Phone"
    });
    await expect(passkeyService.rename({ userId: user.id, id: credential.id, name: "" })).resolves.toMatchObject({
      name: "Phone"
    });
  });

  test("refuses to rename or remove another user's passkey, or a missing one", async () => {
    const { passkeyService, webAuthnCredentialStore, addUser, addPasskeys } = arrangeMfa();
    const owner = addUser();
    const intruder = addUser();
    await addPasskeys(owner.id);
    const [credential] = await webAuthnCredentialStore.listByUser(owner.id);

    await expect(passkeyService.rename({ userId: intruder.id, id: credential.id, name: "x" })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
    await expect(passkeyService.remove({ userId: intruder.id, id: credential.id })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
    await expect(passkeyService.remove({ userId: owner.id, id: "missing" })).rejects.toBeInstanceOf(
      EntityNotFoundError
    );
    expect(await webAuthnCredentialStore.listByUser(owner.id)).toHaveLength(1);
  });

  test("refuses to rename a passkey removed after it was read", async () => {
    // Setup
    const { passkeyService, webAuthnCredentialStore, addUser, addPasskeys } = arrangeMfa();
    const user = addUser();
    await addPasskeys(user.id);
    const [credential] = await webAuthnCredentialStore.listByUser(user.id);
    const findById = webAuthnCredentialStore.findById.bind(webAuthnCredentialStore);
    vi.spyOn(webAuthnCredentialStore, "findById").mockImplementationOnce(async (id) => {
      const read = await findById(id);
      await webAuthnCredentialStore.delete(read!);
      return read;
    });

    // Action
    const result = passkeyService.rename({ userId: user.id, id: credential.id, name: "Phone" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(await webAuthnCredentialStore.listByUser(user.id)).toEqual([]);
  });

  test("removing one of several passkeys leaves the selected method alone", async () => {
    const { passkeyService, webAuthnCredentialStore, userStore, addUser, addPasskeys } = arrangeMfa();
    const user = addUser({ isMfaEnabled: true, selectedMfaMethod: MfaMethod.WEBAUTHN });
    await addPasskeys(user.id, 2);
    const [first] = await webAuthnCredentialStore.listByUser(user.id);

    await passkeyService.remove({ userId: user.id, id: first.id });

    expect(await webAuthnCredentialStore.listByUser(user.id)).toHaveLength(1);
    expect(userStore.row(user.id)?.selectedMfaMethod).toBe(MfaMethod.WEBAUTHN);
  });

  test("removing the last passkey hands the selection to another configured method", async () => {
    const { passkeyService, webAuthnCredentialStore, userStore, addUser, addPasskeys, addTotp } = arrangeMfa();
    const user = addUser({ isMfaEnabled: true, selectedMfaMethod: MfaMethod.WEBAUTHN });
    await addPasskeys(user.id);
    await addTotp(user.id);
    const [credential] = await webAuthnCredentialStore.listByUser(user.id);

    await passkeyService.remove({ userId: user.id, id: credential.id });

    expect(await webAuthnCredentialStore.listByUser(user.id)).toHaveLength(0);
    expect(userStore.row(user.id)?.selectedMfaMethod).toBe(MfaMethod.TOTP);
  });

  test("removing the last usable factor is refused while MFA is on", async () => {
    const { passkeyService, webAuthnCredentialStore, addUser, addPasskeys } = arrangeMfa({ smtp: false });
    const user = addUser({ isMfaEnabled: true, selectedMfaMethod: MfaMethod.WEBAUTHN });
    await addPasskeys(user.id);
    const [credential] = await webAuthnCredentialStore.listByUser(user.id);

    await expect(passkeyService.remove({ userId: user.id, id: credential.id })).rejects.toBeInstanceOf(
      RuleViolationError
    );
    expect(await webAuthnCredentialStore.listByUser(user.id)).toHaveLength(1);
  });
});
