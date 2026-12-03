import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { OauthGrantType } from "@app/lib/auth/oauth";
import { crypto } from "@app/lib/crypto/cryptography";
import { asDate } from "@app/lib/fn/dates";

import { AuthorizationClient } from "./authorization-client";

export type TOauthClientRecord = {
  id: string;
  orgId: string;
  name: string;
  description: string | null;
  clientId: string;
  clientSecretHash: string;
  clientSecretPrefix: string;
  redirectUris: string[];
  requirePkce: boolean;
  grantTypes: OauthGrantType[];
  tokenExchangeAudience: string | null;
  tokenExchangeIdpSatisfiesMfa: boolean;
  accessTokenTTL: number;
  createdAt: Date;
  updatedAt: Date;
};

export type TOauthClientView = Omit<TOauthClientRecord, "clientSecretHash">;

export type TRegisterOauthClientInput = {
  orgId: string;
  name: string;
  description?: string;
  grantTypes: OauthGrantType[];
  redirectUris: string[];
  requirePkce?: boolean;
  accessTokenTTL?: number;
  tokenExchangeAudience?: string;
  tokenExchangeIdpSatisfiesMfa?: boolean;
  clientSecretHash: string;
  clientSecretPrefix: string;
};

// What an admin supplies to change a client. A field left out stays as it is; `description` and
// `tokenExchangeAudience` take null to clear.
export type TOauthClientChange = {
  name?: string;
  description?: string | null;
  grantTypes?: OauthGrantType[];
  redirectUris?: string[];
  requirePkce?: boolean;
  accessTokenTTL?: number;
  tokenExchangeAudience?: string | null;
  tokenExchangeIdpSatisfiesMfa?: boolean;
};

type TGrantConfig = {
  grantTypes: OauthGrantType[];
  resolved: {
    redirectUris: string[];
    tokenExchangeAudience?: string | null;
  };
  supplied: {
    redirectUris?: string[];
    requirePkce?: boolean;
    tokenExchangeAudience?: string | null;
    tokenExchangeIdpSatisfiesMfa?: boolean;
  };
};

type TTokenExchangeTrust = {
  isEnabled: boolean;
  audience?: string | null;
  idpSatisfiesMfa?: boolean | null;
};

// An application an org admin registered: an OAuth client with a secret, redirect URIs, and the grants it may use. Each
// grant makes a different subset of its fields meaningful (RFC 7591), which `register` and `reconfigure` enforce.
export class OauthClient extends AuthorizationClient {
  static readonly DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 86400;

  static readonly MIN_ACCESS_TOKEN_TTL_SECONDS = 60;

  static readonly MAX_ACCESS_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

  private constructor(private record: TOauthClientRecord) {
    super();
  }

  // The caller hashes the secret (bcrypt is async) and passes the hash with its first characters, which the admin UI
  // shows to tell secrets apart.
  static register(input: TRegisterOauthClientInput, now: Date = new Date()): OauthClient {
    OauthClient.assertValidGrantConfig({
      grantTypes: input.grantTypes,
      resolved: { redirectUris: input.redirectUris, tokenExchangeAudience: input.tokenExchangeAudience ?? null },
      supplied: {
        redirectUris: input.redirectUris,
        requirePkce: input.requirePkce,
        tokenExchangeAudience: input.tokenExchangeAudience,
        tokenExchangeIdpSatisfiesMfa: input.tokenExchangeIdpSatisfiesMfa
      }
    });

    const isTokenExchange = input.grantTypes.includes(OauthGrantType.TokenExchange);
    return new OauthClient({
      id: randomUUID(),
      orgId: input.orgId,
      name: input.name,
      description: input.description ?? null,
      clientId: `oauth_client_${crypto.randomBytes(16).toString("hex")}`,
      clientSecretHash: input.clientSecretHash,
      clientSecretPrefix: input.clientSecretPrefix,
      redirectUris: [...input.redirectUris],
      requirePkce: input.requirePkce ?? false,
      grantTypes: [...input.grantTypes],
      tokenExchangeAudience: isTokenExchange ? (input.tokenExchangeAudience ?? null) : null,
      tokenExchangeIdpSatisfiesMfa: isTokenExchange ? (input.tokenExchangeIdpSatisfiesMfa ?? false) : false,
      accessTokenTTL: input.accessTokenTTL ?? OauthClient.DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TOauthClientRecord): OauthClient {
    return new OauthClient({
      ...record,
      redirectUris: [...record.redirectUris],
      grantTypes: [...record.grantTypes],
      requirePkce: Boolean(record.requirePkce),
      tokenExchangeIdpSatisfiesMfa: Boolean(record.tokenExchangeIdpSatisfiesMfa),
      accessTokenTTL: Number(record.accessTokenTTL),
      createdAt: asDate(record.createdAt),
      updatedAt: asDate(record.updatedAt)
    });
  }

  // Whether a token lifetime is within what the instance allows. A lifetime left out is the default, always within.
  static assertAccessTokenTtlWithin(accessTokenTTL: number | undefined, instanceLimitSeconds: number): void {
    if (accessTokenTTL !== undefined && accessTokenTTL > instanceLimitSeconds) {
      throw new RuleViolationError({
        message: `The access token lifetime cannot exceed ${instanceLimitSeconds} seconds.`
      });
    }
  }

  // Whether a new client of these grants establishes federation trust, which takes SSO permission to register.
  static registersTokenExchange(grantTypes: OauthGrantType[]): boolean {
    return grantTypes.includes(OauthGrantType.TokenExchange);
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get name(): string {
    return this.record.name;
  }

  get description(): string | null {
    return this.record.description;
  }

  get clientId(): string {
    return this.record.clientId;
  }

  get redirectUris(): string[] {
    return [...this.record.redirectUris];
  }

  get requirePkce(): boolean {
    return this.record.requirePkce;
  }

  get grantTypes(): OauthGrantType[] {
    return [...this.record.grantTypes];
  }

  get accessTokenTTL(): number {
    return this.record.accessTokenTTL;
  }

  get tokenExchangeAudience(): string | null {
    return this.record.tokenExchangeAudience;
  }

  get tokenExchangeIdpSatisfiesMfa(): boolean {
    return this.record.tokenExchangeIdpSatisfiesMfa;
  }

  get usesTokenExchange(): boolean {
    return this.isGrantEnabled(OauthGrantType.TokenExchange);
  }

  protected get registeredRedirectUris(): string[] {
    return this.record.redirectUris;
  }

  async verifySecret(clientSecret: string): Promise<boolean> {
    return crypto.hashing().compareHash(clientSecret, this.record.clientSecretHash);
  }

  rotateSecret({
    clientSecretHash,
    clientSecretPrefix
  }: {
    clientSecretHash: string;
    clientSecretPrefix: string;
  }): void {
    this.record = { ...this.record, clientSecretHash, clientSecretPrefix };
  }

  // Whether the change establishes federation trust: a token exchange client being set up or having its audience or MFA
  // declaration touched. Changing it takes SSO permission on top of the permission to edit the client, so the caller
  // asks before `reconfigure`, which refuses an invalid configuration.
  touchesTokenExchangeTrust(change: TOauthClientChange): boolean {
    const isTokenExchange = (change.grantTypes ?? this.record.grantTypes).includes(OauthGrantType.TokenExchange);
    return (
      isTokenExchange &&
      (change.grantTypes !== undefined ||
        change.tokenExchangeAudience !== undefined ||
        change.tokenExchangeIdpSatisfiesMfa !== undefined)
    );
  }

  // Applies a change to the grant configuration, and what the grants make meaningless goes with it: redirect URIs and
  // PKCE when the client is not redirect-based, the audience and MFA declaration when it does not exchange tokens.
  // Returns whether the change took back federation trust the client held, in which case the tokens issued under the
  // old configuration have to go with it.
  reconfigure(change: TOauthClientChange): { withdrewTokenExchangeTrust: boolean } {
    const grantTypes = change.grantTypes ?? this.record.grantTypes;
    const wasTokenExchange = this.usesTokenExchange;
    const isTokenExchange = grantTypes.includes(OauthGrantType.TokenExchange);
    const isRedirectBased = grantTypes.includes(OauthGrantType.AuthorizationCode);

    const tokenExchangeAudience =
      change.tokenExchangeAudience !== undefined ? change.tokenExchangeAudience : this.record.tokenExchangeAudience;
    const tokenExchangeIdpSatisfiesMfa =
      change.tokenExchangeIdpSatisfiesMfa ?? this.record.tokenExchangeIdpSatisfiesMfa;

    OauthClient.assertValidGrantConfig({
      grantTypes,
      resolved: { redirectUris: change.redirectUris ?? this.record.redirectUris, tokenExchangeAudience },
      supplied: {
        redirectUris: change.redirectUris,
        requirePkce: change.requirePkce,
        tokenExchangeAudience: change.tokenExchangeAudience,
        tokenExchangeIdpSatisfiesMfa: change.tokenExchangeIdpSatisfiesMfa
      }
    });

    const nextAudience = isTokenExchange ? tokenExchangeAudience : null;
    const nextIdpSatisfiesMfa = isTokenExchange ? tokenExchangeIdpSatisfiesMfa : false;

    const withdrewTokenExchangeTrust = OauthClient.hasWithdrawnTokenExchangeTrust(
      {
        isEnabled: wasTokenExchange,
        audience: this.record.tokenExchangeAudience,
        idpSatisfiesMfa: this.record.tokenExchangeIdpSatisfiesMfa
      },
      { isEnabled: isTokenExchange, audience: nextAudience, idpSatisfiesMfa: nextIdpSatisfiesMfa }
    );

    this.record = {
      ...this.record,
      name: change.name ?? this.record.name,
      description: change.description !== undefined ? change.description : this.record.description,
      grantTypes: change.grantTypes ? [...change.grantTypes] : this.record.grantTypes,
      redirectUris: isRedirectBased ? [...(change.redirectUris ?? this.record.redirectUris)] : [],
      requirePkce: isRedirectBased ? (change.requirePkce ?? this.record.requirePkce) : false,
      accessTokenTTL: change.accessTokenTTL ?? this.record.accessTokenTTL,
      tokenExchangeAudience: nextAudience,
      tokenExchangeIdpSatisfiesMfa: nextIdpSatisfiesMfa
    };

    return { withdrewTokenExchangeTrust };
  }

  // Whether this client, as an exchange authenticated it, has lost the authority it was granted since: deleted (no
  // `current`), secret rotated, or the grant withdrawn. Comparing the stored hashes is enough, since a rotation writes
  // a fresh bcrypt hash.
  //
  // Token exchange also compares the two fields carrying its federation trust: the audience is all that stands between
  // the caller and any token the issuer signs, and the IdP-MFA flag is what lets an exchange skip an MFA requirement.
  // The exchange reads both off a replica, so without this they'd survive the change for the length of the replication
  // lag.
  hasLostAuthority(current: OauthClient | null, grantType: OauthGrantType): boolean {
    if (!current) return true;
    if (current.record.clientSecretHash !== this.record.clientSecretHash) return true;
    if (!current.isGrantEnabled(grantType)) return true;

    if (grantType === OauthGrantType.TokenExchange) {
      return (
        current.record.tokenExchangeAudience !== this.record.tokenExchangeAudience ||
        current.record.tokenExchangeIdpSatisfiesMfa !== this.record.tokenExchangeIdpSatisfiesMfa
      );
    }

    return false;
  }

  toJSON(): TOauthClientRecord {
    return { ...this.record, redirectUris: [...this.record.redirectUris], grantTypes: [...this.record.grantTypes] };
  }

  // What leaves the domain: the record without the secret's hash.
  toSanitizedJSON(): TOauthClientView {
    const { clientSecretHash, ...view } = this.toJSON();
    return view;
  }

  // Whether an update takes back federation trust the client already holds. An admin narrowing it is responding to a
  // problem, so it has to reach the tokens already out there instead of waiting for them to expire.
  //
  // Any audience change counts, in either direction, since tokens issued under the old one were accepted on a basis that
  // no longer holds. The MFA declaration only counts when switched off: turning it on widens what is exchangeable
  // without invalidating anything already issued.
  private static hasWithdrawnTokenExchangeTrust(previous: TTokenExchangeTrust, next: TTokenExchangeTrust): boolean {
    if (!previous.isEnabled) return false;
    if (!next.isEnabled) return true;
    if ((next.audience ?? null) !== (previous.audience ?? null)) return true;

    return Boolean(previous.idpSatisfiesMfa) && !next.idpSatisfiesMfa;
  }

  private static assertValidGrantConfig({ grantTypes, resolved, supplied }: TGrantConfig): void {
    if (!grantTypes.length) {
      throw new RuleViolationError({ message: "At least one grant type must be enabled for an application." });
    }

    const isRedirectBased = grantTypes.includes(OauthGrantType.AuthorizationCode);
    const isTokenExchange = grantTypes.includes(OauthGrantType.TokenExchange);

    if (isRedirectBased && isTokenExchange) {
      throw new RuleViolationError({
        message: `The '${OauthGrantType.TokenExchange}' grant cannot be combined with the '${OauthGrantType.AuthorizationCode}' grant. An application uses one or the other. Register a second application if you need both flows.`
      });
    }

    if (grantTypes.includes(OauthGrantType.RefreshToken) && !isRedirectBased) {
      throw new RuleViolationError({
        message: `The '${OauthGrantType.RefreshToken}' grant requires the '${OauthGrantType.AuthorizationCode}' grant, because refresh tokens are only issued by the authorization code flow.`
      });
    }

    if (isRedirectBased && !resolved.redirectUris.length) {
      throw new RuleViolationError({
        message: `At least one redirect URI is required for the '${OauthGrantType.AuthorizationCode}' grant.`
      });
    }

    if (!isRedirectBased && supplied.redirectUris?.length) {
      throw new RuleViolationError({
        message: `Redirect URIs only apply to the '${OauthGrantType.AuthorizationCode}' grant. Enable that grant or remove the redirect URIs.`
      });
    }

    if (!isRedirectBased && supplied.requirePkce) {
      throw new RuleViolationError({
        message: `PKCE only applies to the '${OauthGrantType.AuthorizationCode}' grant. Enable that grant or turn off the PKCE requirement.`
      });
    }

    if (isTokenExchange && !resolved.tokenExchangeAudience?.trim()) {
      throw new RuleViolationError({
        message: `A token exchange audience is required for the '${OauthGrantType.TokenExchange}' grant. Set it to the audience your identity provider puts in tokens it issues for this application.`
      });
    }

    if (!isTokenExchange && supplied.tokenExchangeAudience?.trim()) {
      throw new RuleViolationError({
        message: `The token exchange audience only applies to the '${OauthGrantType.TokenExchange}' grant. Enable that grant or remove the audience.`
      });
    }

    if (!isTokenExchange && supplied.tokenExchangeIdpSatisfiesMfa) {
      throw new RuleViolationError({
        message: `The identity provider MFA declaration only applies to the '${OauthGrantType.TokenExchange}' grant. Enable that grant or turn the declaration off.`
      });
    }
  }
}
