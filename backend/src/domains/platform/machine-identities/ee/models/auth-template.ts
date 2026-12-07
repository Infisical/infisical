import { randomUUID } from "node:crypto";

import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";

export type TAuthTemplateRecord = {
  id: string;
  orgId: string;
  name: string;
  authMethod: string;
  // The template's settings as JSON under the org's data key, without the gateway columns.
  templateFields: Buffer;
  // The retired gateway v1 column. Never written except to clear it on a gateway edit.
  gatewayId?: string | null;
  gatewayV2Id?: string | null;
  gatewayPoolId?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type TAuthTemplateGatewayColumns = {
  gatewayId: string | null;
  gatewayV2Id: string | null;
  gatewayPoolId: string | null;
};

// What every read answers: the row with each write-only credential replaced by a has<Field> presence flag.
export type TAuthTemplateView = {
  id: string;
  orgId: string;
  name: string;
  authMethod: string;
  createdAt: Date;
  updatedAt: Date;
  templateFields: Record<string, unknown>;
};

// Frozen: the API's template field names per method, which a patch may set. A secret field never leaves the backend.
export const AUTH_TEMPLATE_FIELD_KEYS = {
  ldap: ["url", "bindDN", "bindPass", "searchBase", "ldapCaCertificate"],
  kubernetes: [
    "tokenReviewMode",
    "kubernetesHost",
    "caCert",
    "verifyTlsCertificate",
    "tokenReviewerJwt",
    "gatewayId",
    "gatewayPoolId",
    "allowedAudience"
  ],
  oidc: ["oidcDiscoveryUrl", "boundIssuer", "boundAudiences", "caCert"]
} as const satisfies Record<string, readonly string[]>;

const SECRET_FIELD_KEYS: Record<string, readonly string[]> = {
  ldap: ["bindPass"],
  kubernetes: ["tokenReviewerJwt"],
  oidc: []
};

// The gateway lives in columns rather than the encrypted fields so it can carry a foreign key: ON DELETE SET NULL then
// clears it in step with the same columns on the linked configs, and no stale id outlives a deleted gateway.
const GATEWAY_FIELD_KEYS = ["gatewayId", "gatewayPoolId"];

const fieldKeysOf = (authMethod: string): readonly string[] =>
  Object.hasOwn(AUTH_TEMPLATE_FIELD_KEYS, authMethod)
    ? (AUTH_TEMPLATE_FIELD_KEYS as Record<string, readonly string[]>)[authMethod]
    : [];

// A named set of auth method settings an org's identities link to; an edit is copied into every linked config.
export class AuthTemplate {
  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private readonly nameValue: string,
    private readonly authMethodValue: string,
    private readonly encryptedFieldsValue: Buffer,
    private readonly gatewayIdValue: string | null,
    private readonly gatewayV2IdValue: string | null,
    private readonly gatewayPoolIdValue: string | null,
    private readonly createdAtValue: Date,
    private readonly updatedAtValue: Date
  ) {}

  static create(
    {
      orgId,
      name,
      authMethod,
      encryptedFields,
      gatewayV2Id,
      gatewayPoolId
    }: {
      orgId: string;
      name: string;
      authMethod: string;
      encryptedFields: Buffer;
      gatewayV2Id: string | null;
      gatewayPoolId: string | null;
    },
    now: Date = new Date()
  ): AuthTemplate {
    return new AuthTemplate(
      randomUUID(),
      orgId,
      name,
      authMethod,
      encryptedFields,
      null,
      gatewayV2Id,
      gatewayPoolId,
      now,
      now
    );
  }

  static restore(record: TAuthTemplateRecord): AuthTemplate {
    return new AuthTemplate(
      record.id,
      record.orgId,
      record.name,
      record.authMethod,
      record.templateFields,
      record.gatewayId ?? null,
      record.gatewayV2Id ?? null,
      record.gatewayPoolId ?? null,
      record.createdAt,
      record.updatedAt
    );
  }

  static isSupportedMethod(authMethod: string): boolean {
    return Object.hasOwn(AUTH_TEMPLATE_FIELD_KEYS, authMethod);
  }

  // What the encrypted fields hold: the settings without the gateway, which the columns carry.
  static toStoredFields(fields: Record<string, unknown>): Record<string, unknown> {
    const stored = { ...fields };
    GATEWAY_FIELD_KEYS.forEach((key) => delete stored[key]);
    return stored;
  }

  get id(): string {
    return this.idValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get name(): string {
    return this.nameValue;
  }

  get authMethod(): string {
    return this.authMethodValue;
  }

  get encryptedFields(): Buffer {
    return this.encryptedFieldsValue;
  }

  get gatewayColumns(): TAuthTemplateGatewayColumns {
    return {
      gatewayId: this.gatewayIdValue,
      gatewayV2Id: this.gatewayV2IdValue,
      gatewayPoolId: this.gatewayPoolIdValue
    };
  }

  get updatedAt(): Date {
    return this.updatedAtValue;
  }

  // A method whose fields include a gateway (Kubernetes) reads it back from the columns, as a plain gatewayId: the
  // gatewayV2Id column name stays out of the API.
  withGatewayFields(storedFields: Record<string, unknown>): Record<string, unknown> {
    if (!fieldKeysOf(this.authMethodValue).includes("gatewayId")) return storedFields;
    return { ...storedFields, gatewayId: this.gatewayV2IdValue, gatewayPoolId: this.gatewayPoolIdValue };
  }

  assertPatchKeys(patch: Record<string, unknown>): void {
    const allowed = fieldKeysOf(this.authMethodValue);
    const invalidKeys = Object.keys(patch).filter((key) => !allowed.includes(key));
    if (invalidKeys.length > 0) {
      throw new RuleViolationError({
        message: `Template fields [${invalidKeys.join(", ")}] are not valid for a '${this.authMethodValue}' auth template`
      });
    }
  }

  // The edit was authorized against checkedIdentityIds; a config linked since would take settings nobody checked.
  assertNoLinksSince(checkedIdentityIds: string[], linkedIdentityIds: string[]): void {
    const uncheckedCount = linkedIdentityIds.filter((identityId) => !checkedIdentityIds.includes(identityId)).length;
    if (uncheckedCount > 0) {
      throw new StateConflictError({
        message: `${uncheckedCount} ${uncheckedCount === 1 ? "identity was" : "identities were"} linked to auth template '${this.nameValue}' while it was being edited. Retry the update.`
      });
    }
  }

  // Template credentials are write-only: the edit UI keeps a stored one by leaving the field out, and clears it
  // through the presence flag.
  view(fields: Record<string, unknown>): TAuthTemplateView {
    const redacted = { ...fields };
    const secretKeys = Object.hasOwn(SECRET_FIELD_KEYS, this.authMethodValue)
      ? SECRET_FIELD_KEYS[this.authMethodValue]
      : [];
    secretKeys.forEach((key) => {
      const value = redacted[key];
      delete redacted[key];
      redacted[`has${key.charAt(0).toUpperCase()}${key.slice(1)}`] = typeof value === "string" && value.length > 0;
    });
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      name: this.nameValue,
      authMethod: this.authMethodValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue,
      templateFields: redacted
    };
  }

  toJSON(): TAuthTemplateRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      name: this.nameValue,
      authMethod: this.authMethodValue,
      templateFields: this.encryptedFieldsValue,
      gatewayId: this.gatewayIdValue,
      gatewayV2Id: this.gatewayV2IdValue,
      gatewayPoolId: this.gatewayPoolIdValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
