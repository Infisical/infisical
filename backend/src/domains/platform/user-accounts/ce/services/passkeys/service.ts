import {
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
  VerifiedAuthenticationResponse,
  VerifiedRegistrationResponse,
  verifyAuthenticationResponse,
  verifyRegistrationResponse
} from "@simplewebauthn/server";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { MfaMethod } from "@app/lib/auth/actor-types";

import { TokenType } from "../../models/one-time-token";
import { TMfaChallengeCache, TMfaStores, TUserStore, TWebAuthnCredentialStore } from "../dependencies";
import { TMfaFactorService } from "../mfa-factors/service";
import { TOneTimeTokenService } from "../one-time-tokens/service";

export type TPasskeyConfig = {
  // SITE_URL: the relying party's id and origin. Local development when unset.
  siteUrl?: string;
  isFipsEnabled: () => boolean;
};

export type TPasskeyList = {
  fipsEnabled: boolean;
  credentials: {
    id: string;
    credentialId: string;
    name: string | null;
    transports: string[] | null;
    createdAt: Date;
    lastUsedAt: Date | null;
  }[];
};

export type TPasskeyService = {
  // The first step of registering a passkey.
  generateRegistrationOptions(userId: string): Promise<PublicKeyCredentialCreationOptionsJSON>;
  verifyRegistration(input: {
    userId: string;
    registrationResponse: RegistrationResponseJSON;
    name?: string;
  }): Promise<{ credentialId: string; name: string | null }>;
  generateAuthenticationOptions(userId: string): Promise<PublicKeyCredentialRequestOptionsJSON>;
  // Verifies the passkey and issues the one-time session token that completes the sign-in or step-up.
  verifyAuthentication(input: {
    userId: string;
    authenticationResponse: AuthenticationResponseJSON;
  }): Promise<{ verified: boolean; credentialId: string; sessionToken: string }>;
  list(userId: string): Promise<TPasskeyList>;
  remove(input: { userId: string; id: string }): Promise<{ success: boolean }>;
  rename(input: {
    userId: string;
    id: string;
    name?: string;
  }): Promise<{ id: string; credentialId: string; name: string | null }>;
};

const RP_NAME = "Infisical";

// ES256 and RS256 only. The library default also offers and accepts EdDSA (-8), which Ed25519-capable authenticators
// pick first, but Ed25519 cannot be verified under FIPS mode (the OpenSSL FIPS provider rejects the key import), so such
// a credential would enroll and then always fail MFA. ES256 is mandatory for FIDO2 authenticators.
const SUPPORTED_COSE_ALGORITHM_IDS = [-7, -257];

const asTransports = (transports: string[] | null) => transports as AuthenticatorTransportFuture[];

export class PasskeyService implements TPasskeyService {
  private readonly rpId: string;

  private readonly origin: string;

  constructor(
    private readonly userStore: TUserStore,
    private readonly webAuthnCredentialStore: TWebAuthnCredentialStore,
    private readonly transactionRunner: TTransactionRunner<TMfaStores>,
    private readonly challengeCache: TMfaChallengeCache,
    private readonly oneTimeTokenService: TOneTimeTokenService,
    private readonly mfaFactorService: TMfaFactorService,
    private readonly config: TPasskeyConfig
  ) {
    this.origin = config.siteUrl || "http://localhost:8080";
    this.rpId = new URL(this.origin).hostname;
  }

  async generateRegistrationOptions(userId: string): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const user = await this.userStore.findById(userId);
    if (!user) throw new EntityNotFoundError({ message: "User not found" });

    const existing = await this.webAuthnCredentialStore.listByUser(userId);
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: this.rpId,
      userID: Buffer.from(userId, "utf-8"),
      userName: user.email || "",
      userDisplayName: user.email || "",
      attestationType: "none",
      supportedAlgorithmIDs: SUPPORTED_COSE_ALGORITHM_IDS,
      excludeCredentials: existing.map((credential) => ({
        id: credential.credentialId,
        transports: asTransports(credential.transports)
      })),
      authenticatorSelection: { requireResidentKey: true, residentKey: "required", userVerification: "required" }
    });

    await this.challengeCache.putWebAuthnChallenge(userId, options.challenge);
    return options;
  }

  async verifyRegistration({
    userId,
    registrationResponse,
    name
  }: {
    userId: string;
    registrationResponse: RegistrationResponseJSON;
    name?: string;
  }): Promise<{ credentialId: string; name: string | null }> {
    const user = await this.userStore.findById(userId);
    if (!user) throw new EntityNotFoundError({ message: "User not found" });

    const expectedChallenge = await this.challengeCache.findWebAuthnChallenge(userId);
    if (!expectedChallenge) {
      throw new RuleViolationError({ message: "Challenge not found or expired. Please try registering again." });
    }

    let verification: VerifiedRegistrationResponse;
    try {
      verification = await verifyRegistrationResponse({
        response: registrationResponse,
        expectedChallenge,
        expectedOrigin: this.origin,
        expectedRPID: this.rpId,
        requireUserVerification: true,
        supportedAlgorithmIDs: SUPPORTED_COSE_ALGORITHM_IDS
      });
    } catch (error: unknown) {
      await this.challengeCache.deleteWebAuthnChallenge(userId);
      throw new RuleViolationError({
        message: `Registration verification failed: ${error instanceof Error ? error.message : "Unknown error"}`,
        cause: error
      });
    }

    if (!verification.verified || !verification.registrationInfo) {
      await this.challengeCache.deleteWebAuthnChallenge(userId);
      throw new RuleViolationError({ message: "Registration verification failed" });
    }

    const { credential: registered } = verification.registrationInfo;
    if (await this.webAuthnCredentialStore.findByCredentialId(registered.id)) {
      await this.challengeCache.deleteWebAuthnChallenge(userId);
      throw new RuleViolationError({ message: "This credential has already been registered" });
    }

    const credential = await this.webAuthnCredentialStore.insert({
      userId,
      credentialId: registered.id,
      publicKey: Buffer.from(registered.publicKey).toString("base64url"),
      counter: registered.counter,
      transports: registrationResponse.response.transports || null,
      name: name || "Passkey"
    });
    await this.challengeCache.deleteWebAuthnChallenge(userId);

    return { credentialId: credential.credentialId, name: credential.name };
  }

  async generateAuthenticationOptions(userId: string): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const credentials = await this.webAuthnCredentialStore.listByUser(userId);
    if (credentials.length === 0) throw new EntityNotFoundError({ message: "No passkeys registered for this user" });

    const options = await generateAuthenticationOptions({
      rpID: this.rpId,
      allowCredentials: credentials.map((credential) => ({
        id: credential.credentialId,
        transports: asTransports(credential.transports)
      })),
      userVerification: "required"
    });

    await this.challengeCache.putWebAuthnChallenge(userId, options.challenge);
    return options;
  }

  async verifyAuthentication({
    userId,
    authenticationResponse
  }: {
    userId: string;
    authenticationResponse: AuthenticationResponseJSON;
  }): Promise<{ verified: boolean; credentialId: string; sessionToken: string }> {
    if (!authenticationResponse.id) throw new RuleViolationError({ message: "Invalid authentication response" });

    const credential = await this.webAuthnCredentialStore.findByCredentialId(authenticationResponse.id);
    if (!credential) throw new EntityNotFoundError({ message: "Credential not found" });
    credential.assertOwnedBy(userId);

    const expectedChallenge = await this.challengeCache.findWebAuthnChallenge(userId);
    if (!expectedChallenge) {
      throw new RuleViolationError({ message: "Challenge not found or expired. Please try authenticating again." });
    }

    let verification: VerifiedAuthenticationResponse;
    try {
      verification = await verifyAuthenticationResponse({
        response: authenticationResponse,
        expectedChallenge,
        expectedOrigin: this.origin,
        expectedRPID: this.rpId,
        credential: {
          id: credential.credentialId,
          publicKey: Buffer.from(credential.publicKey, "base64url"),
          counter: credential.counter
        },
        requireUserVerification: true
      });
    } catch (error: unknown) {
      await this.challengeCache.deleteWebAuthnChallenge(userId);
      throw new RuleViolationError({
        message: `Authentication verification failed: ${error instanceof Error ? error.message : "Unknown error"}`,
        cause: error
      });
    }

    if (!verification.verified) {
      await this.challengeCache.deleteWebAuthnChallenge(userId);
      throw new RuleViolationError({ message: "Authentication verification failed" });
    }

    credential.recordUse({ counter: verification.authenticationInfo.newCounter, at: new Date() });
    if (!(await this.webAuthnCredentialStore.saveUse(credential))) {
      throw new EntityNotFoundError({ message: "Credential not found" });
    }
    await this.challengeCache.deleteWebAuthnChallenge(userId);

    const sessionToken = await this.oneTimeTokenService.issue({ type: TokenType.TOKEN_WEBAUTHN_SESSION, userId });
    return { verified: true, credentialId: credential.credentialId, sessionToken };
  }

  async list(userId: string): Promise<TPasskeyList> {
    const credentials = await this.webAuthnCredentialStore.listByUser(userId);
    return {
      fipsEnabled: this.config.isFipsEnabled(),
      credentials: credentials.map((credential) => ({
        id: credential.id,
        credentialId: credential.credentialId,
        name: credential.name,
        transports: credential.transports,
        createdAt: credential.createdAt,
        lastUsedAt: credential.lastUsedAt
      }))
    };
  }

  async remove({ userId, id }: { userId: string; id: string }): Promise<{ success: boolean }> {
    const credential = await this.webAuthnCredentialStore.findById(id);
    if (!credential) throw new EntityNotFoundError({ message: "Credential not found" });
    credential.assertOwnedBy(userId);

    const isLastPasskey = (await this.webAuthnCredentialStore.listByUser(userId)).length === 1;
    const replacement = isLastPasskey
      ? await this.mfaFactorService.resolveMethodAfterRemoval(userId, MfaMethod.WEBAUTHN)
      : null;
    const user = replacement ? await this.userStore.findById(userId) : null;

    await this.transactionRunner.run(async ({ stores }) => {
      await stores.webAuthnCredentialStore.delete(credential);
      if (replacement && user) {
        user.selectMfaMethod(replacement);
        await stores.userStore.saveSelectedMfaMethod(user);
      }
    });
    return { success: true };
  }

  async rename({
    userId,
    id,
    name
  }: {
    userId: string;
    id: string;
    name?: string;
  }): Promise<{ id: string; credentialId: string; name: string | null }> {
    const credential = await this.webAuthnCredentialStore.findById(id);
    if (!credential) throw new EntityNotFoundError({ message: "Credential not found" });
    credential.assertOwnedBy(userId);

    credential.rename(name);
    const saved = await this.webAuthnCredentialStore.saveName(credential);
    if (!saved) throw new EntityNotFoundError({ message: "Credential not found" });
    return { id: saved.id, credentialId: saved.credentialId, name: saved.name };
  }
}
