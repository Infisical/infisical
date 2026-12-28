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

// A field left out stays as it is; `description` and `tokenExchangeAudience` take null to clear.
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

// Each grant makes a different subset of the fields meaningful (RFC 7591), which `register` and `reconfigure` enforce.
export class OauthClient extends AuthorizationClient {
  static readonly DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 86400;

  static readonly MIN_ACCESS_TOKEN_TTL_SECONDS = 60;

  static readonly MAX_ACCESS_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;

  private constructor(
    readonly id: string,
    private readonly ownerOrgId: string,
    private clientName: string,
    private clientDescription: string | null,
    private readonly generatedClientId: string,
    private clientSecretHash: string,
    private clientSecretPrefix: string,
    private redirectUriList: string[],
    private pkceRequired: boolean,
    private enabledGrantTypes: OauthGrantType[],
    private audience: string | null,
    private idpSatisfiesMfa: boolean,
    private accessTokenLifetime: number,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {
    super();
  }

  // The caller hashes the secret (bcrypt is async). The prefix is what the admin UI shows to tell secrets apart.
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
    return OauthClient.instantiate({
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
    return OauthClient.instantiate({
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

  // A lifetime left out is the default, which is always within the limit.
  static assertAccessTokenTtlWithin(accessTokenTTL: number | undefined, instanceLimitSeconds: number): void {
    if (accessTokenTTL !== undefined && accessTokenTTL > instanceLimitSeconds) {
      throw new RuleViolationError({
        message: `The access token lifetime cannot exceed ${instanceLimitSeconds} seconds.`
      });
    }
  }

  // Federation trust, which takes SSO permission to register.
  static registersTokenExchange(grantTypes: OauthGrantType[]): boolean {
    return grantTypes.includes(OauthGrantType.TokenExchange);
  }

  get orgId(): string {
    return this.ownerOrgId;
  }

  get name(): string {
    return this.clientName;
  }

  get description(): string | null {
    return this.clientDescription;
  }

  get clientId(): string {
    return this.generatedClientId;
  }

  get redirectUris(): string[] {
    return [...this.redirectUriList];
  }

  get requirePkce(): boolean {
    return this.pkceRequired;
  }

  get grantTypes(): OauthGrantType[] {
    return [...this.enabledGrantTypes];
  }

  get accessTokenTTL(): number {
    return this.accessTokenLifetime;
  }

  // eslint-disable-next-line class-methods-use-this
  get publicClientHost(): null {
    return null;
  }

  get tokenExchangeAudience(): string | null {
    return this.audience;
  }

  get tokenExchangeIdpSatisfiesMfa(): boolean {
    return this.idpSatisfiesMfa;
  }

  get usesTokenExchange(): boolean {
    return this.isGrantEnabled(OauthGrantType.TokenExchange);
  }

  protected get registeredRedirectUris(): string[] {
    return this.redirectUriList;
  }

  async verifySecret(clientSecret: string): Promise<boolean> {
    return crypto.hashing().compareHash(clientSecret, this.clientSecretHash);
  }

  rotateSecret({
    clientSecretHash,
    clientSecretPrefix
  }: {
    clientSecretHash: string;
    clientSecretPrefix: string;
  }): void {
    this.clientSecretHash = clientSecretHash;
    this.clientSecretPrefix = clientSecretPrefix;
  }

  // Changing federation trust takes SSO permission on top of edit permission, so the caller asks before `reconfigure`,
  // which refuses an invalid configuration.
  touchesTokenExchangeTrust(change: TOauthClientChange): boolean {
    const isTokenExchange = (change.grantTypes ?? this.enabledGrantTypes).includes(OauthGrantType.TokenExchange);
    return (
      isTokenExchange &&
      (change.grantTypes !== undefined ||
        change.tokenExchangeAudience !== undefined ||
        change.tokenExchangeIdpSatisfiesMfa !== undefined)
    );
  }

  // Clears what the new grants make meaningless: redirect URIs and PKCE without the redirect flow, the audience and MFA
  // declaration without token exchange. When it took back federation trust, the caller has to revoke the old tokens.
  reconfigure(change: TOauthClientChange): { withdrewTokenExchangeTrust: boolean } {
    const grantTypes = change.grantTypes ?? this.enabledGrantTypes;
    const wasTokenExchange = this.usesTokenExchange;
    const isTokenExchange = grantTypes.includes(OauthGrantType.TokenExchange);
    const isRedirectBased = grantTypes.includes(OauthGrantType.AuthorizationCode);

    const tokenExchangeAudience =
      change.tokenExchangeAudience !== undefined ? change.tokenExchangeAudience : this.audience;
    const tokenExchangeIdpSatisfiesMfa = change.tokenExchangeIdpSatisfiesMfa ?? this.idpSatisfiesMfa;

    OauthClient.assertValidGrantConfig({
      grantTypes,
      resolved: { redirectUris: change.redirectUris ?? this.redirectUriList, tokenExchangeAudience },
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
        audience: this.audience,
        idpSatisfiesMfa: this.idpSatisfiesMfa
      },
      { isEnabled: isTokenExchange, audience: nextAudience, idpSatisfiesMfa: nextIdpSatisfiesMfa }
    );

    this.clientName = change.name ?? this.clientName;
    if (change.description !== undefined) this.clientDescription = change.description;
    if (change.grantTypes) this.enabledGrantTypes = [...change.grantTypes];
    this.redirectUriList = isRedirectBased ? [...(change.redirectUris ?? this.redirectUriList)] : [];
    this.pkceRequired = isRedirectBased ? (change.requirePkce ?? this.pkceRequired) : false;
    this.accessTokenLifetime = change.accessTokenTTL ?? this.accessTokenLifetime;
    this.audience = nextAudience;
    this.idpSatisfiesMfa = nextIdpSatisfiesMfa;

    return { withdrewTokenExchangeTrust };
  }

  // Deleted (no `current`), secret rotated or grant withdrawn since authentication. Comparing hashes is enough, since a
  // rotation writes a fresh bcrypt hash. Token exchange also compares its trust fields (the audience is all that stops
  // any token the issuer signs, the IdP-MFA flag skips an MFA requirement): it reads them off a replica, so otherwise
  // they'd survive a change for the replication lag.
  hasLostAuthority(current: OauthClient | null, grantType: OauthGrantType): boolean {
    if (!current) return true;
    if (current.clientSecretHash !== this.clientSecretHash) return true;
    if (!current.isGrantEnabled(grantType)) return true;

    if (grantType === OauthGrantType.TokenExchange) {
      return current.audience !== this.audience || current.idpSatisfiesMfa !== this.idpSatisfiesMfa;
    }

    return false;
  }

  toJSON(): TOauthClientRecord {
    return {
      id: this.id,
      orgId: this.ownerOrgId,
      name: this.clientName,
      description: this.clientDescription,
      clientId: this.generatedClientId,
      clientSecretHash: this.clientSecretHash,
      clientSecretPrefix: this.clientSecretPrefix,
      redirectUris: [...this.redirectUriList],
      requirePkce: this.pkceRequired,
      grantTypes: [...this.enabledGrantTypes],
      tokenExchangeAudience: this.audience,
      tokenExchangeIdpSatisfiesMfa: this.idpSatisfiesMfa,
      accessTokenTTL: this.accessTokenLifetime,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }

  toSanitizedJSON(): TOauthClientView {
    const { clientSecretHash, ...view } = this.toJSON();
    return view;
  }

  private static instantiate(record: TOauthClientRecord): OauthClient {
    return new OauthClient(
      record.id,
      record.orgId,
      record.name,
      record.description,
      record.clientId,
      record.clientSecretHash,
      record.clientSecretPrefix,
      record.redirectUris,
      record.requirePkce,
      record.grantTypes,
      record.tokenExchangeAudience,
      record.tokenExchangeIdpSatisfiesMfa,
      record.accessTokenTTL,
      record.createdAt,
      record.updatedAt
    );
  }

  // An admin narrowing trust is responding to a problem, so it has to reach tokens already out there. Any audience
  // change counts, since tokens issued under the old one no longer have a basis. The MFA declaration only counts when
  // switched off: turning it on widens what's exchangeable without invalidating anything issued.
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
