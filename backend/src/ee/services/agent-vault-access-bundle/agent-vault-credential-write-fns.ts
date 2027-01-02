import { TAgentVaultServices } from "@app/db/schemas";
import { BadRequestError } from "@app/lib/errors";

import {
  isServiceOauthClientChanged,
  oauthServiceSignInFingerprintOf,
  TOauthService
} from "../agent-vault-oauth/agent-vault-oauth-service-settings-fns";
import {
  AgentVaultOauthRegistration,
  TAgentVaultOauthMemberConfig
} from "../agent-vault-oauth/agent-vault-oauth-types";
import { sameMemberProvidedFields } from "../agent-vault-personal-value/agent-vault-personal-value-fns";
import { toOauthVariableSettings } from "../agent-vault-variable/agent-vault-oauth-variable-fns";
import {
  AgentVaultBearerConfigSchema,
  TAgentVaultCredentialConfig
} from "../agent-vault/agent-vault-credential-schemas";
import {
  AgentVaultCredentialType,
  AgentVaultVariableReferenceField,
  TAgentVaultMemberProvidedField
} from "../agent-vault/agent-vault-enums";
import { TAgentVaultCredentialInput, TAgentVaultCredentialUpdate } from "./agent-vault-access-bundle-types";

// `null` clears the sealed column, `undefined` leaves it alone. $decryptCredential reads a NULL secret
// as passthrough, so the two are not interchangeable. The secret holds only the fields the admin sets, so a
// credential every member supplies in full stores none.
export type TCredentialWrite = {
  config: TAgentVaultCredentialConfig;
  secret: Record<string, string> | null | undefined;
  memberProvidedFields: TAgentVaultMemberProvidedField[] | null;
};

const BASIC_HALVES = [
  [AgentVaultVariableReferenceField.CredentialUsername, "username"],
  [AgentVaultVariableReferenceField.CredentialValue, "password"]
] as const;

type TBasicUpdate = Extract<TAgentVaultCredentialUpdate, { type: AgentVaultCredentialType.Basic }>;

// A basic update rewrites the sealed secret when it sends a half or changes which halves are left to members.
const rewritesBasicSecret = (credential: TBasicUpdate, memberFieldsChanged: boolean) =>
  credential.username !== undefined || credential.password !== undefined || memberFieldsChanged;

// The admin halves a rewrite keeps from the sealed secret: not sent, and the admin's both before and after. A half
// that was left to members has nothing sealed to keep.
const keptBasicHalves = (
  credential: TBasicUpdate,
  nextMemberFields: readonly TAgentVaultMemberProvidedField[] | null,
  previousMemberFields: readonly TAgentVaultMemberProvidedField[]
) =>
  BASIC_HALVES.filter(
    ([field, key]) =>
      credential[key] === undefined && !nextMemberFields?.includes(field) && !previousMemberFields.includes(field)
  ).map(([, key]) => key);

export const SSH_KEY_MEMBER_FIELDS_MESSAGE = "SSH keys can't be left to members yet. Set the key on the service.";

const SSH_KEY_PARTS = ["username", "privateKey", "certificate"] as const;

type TSshKeyUpdate = Extract<TAgentVaultCredentialUpdate, { type: AgentVaultCredentialType.SshKey }>;

export const storedHasCertificate = (stored: TAgentVaultServices) =>
  stored.credentialType === AgentVaultCredentialType.SshKey &&
  Boolean((stored.credentialConfig as { hasCertificate?: boolean } | null)?.hasCertificate);

// Only null removes the certificate, so an emptied field can't remove one by accident.
const sentSshKeyPart = (credential: TSshKeyUpdate, part: (typeof SSH_KEY_PARTS)[number]) =>
  part === "certificate" && typeof credential.certificate === "string" && !credential.certificate.trim()
    ? undefined
    : credential[part];

// Removing a certificate that isn't stored changes nothing, so it rewrites no secret and audits no replaced credential.
// The edit form sends `certificate: null` only when the user removes the certificate.
const sendsSshKeyPart = (credential: TSshKeyUpdate, stored: TAgentVaultServices) =>
  SSH_KEY_PARTS.some((part) =>
    part === "certificate" && credential.certificate === null
      ? storedHasCertificate(stored)
      : sentSshKeyPart(credential, part) !== undefined
  );

const assertNoSshKeyMemberFields = (credential: TSshKeyUpdate) => {
  if (credential.memberProvidedFields?.length) {
    throw new BadRequestError({ message: SSH_KEY_MEMBER_FIELDS_MESSAGE });
  }
};

// The certificate stays out of the secret when there is none, so a NULL never reaches the proxy as text.
const sshKeyWrite = (secret: { username?: string | null; privateKey?: string | null; certificate?: string | null }) => {
  if (!secret.username) {
    throw new BadRequestError({ message: "An SSH key credential needs the username to log in as." });
  }
  if (!secret.privateKey) {
    throw new BadRequestError({ message: "An SSH key credential needs a private key." });
  }
  const certificate = secret.certificate || undefined;
  return {
    config: { type: AgentVaultCredentialType.SshKey as const, hasCertificate: Boolean(certificate) },
    secret: {
      username: secret.username,
      privateKey: secret.privateKey,
      ...(certificate ? { certificate } : {})
    },
    memberProvidedFields: null
  };
};

// Sending a value replaces the stored secret, and so does a write that drops a field the admin held: handing it to
// members, or changing the type over a secret that was stored.
export const isStoredSecretReplaced = (
  credential: TAgentVaultCredentialUpdate,
  stored: TAgentVaultServices,
  written: TCredentialWrite["secret"]
) => {
  if (written === undefined) return false;
  if (credential.type !== stored.credentialType) return Boolean(stored.encryptedCredential) || written !== null;
  if (credential.type === AgentVaultCredentialType.Passthrough || credential.type === AgentVaultCredentialType.OAuth) {
    return false;
  }
  if (credential.type === AgentVaultCredentialType.SshKey) return sendsSshKeyPart(credential, stored);

  const previousMemberFields = (stored.memberProvidedFields ?? []) as TAgentVaultMemberProvidedField[];
  const keyOfField: readonly (readonly [TAgentVaultMemberProvidedField, string])[] =
    credential.type === AgentVaultCredentialType.Bearer
      ? [[AgentVaultVariableReferenceField.CredentialValue, "value"]]
      : BASIC_HALVES;
  return keyOfField.some(
    ([field, key]) =>
      (credential as Record<string, unknown>)[key] !== undefined ||
      (!previousMemberFields.includes(field) && written?.[key] === undefined)
  );
};

const OAUTH_NEEDS_AUTHORIZATION_MESSAGE = "An OAuth credential needs a completed authorization";

export const NATIVE_BASIC_NEEDS_USERNAME_MESSAGE =
  "A database or SSH service needs a username to log in as. Set one, or leave the username to each member.";

// A password alone logs in nowhere: every database and SSH login names its user.
export const assertNativeBasicHasUsername = (write: TCredentialWrite) => {
  if (write.config.type !== AgentVaultCredentialType.Basic || write.secret === undefined) return;
  const usernameFromMembers = write.memberProvidedFields?.includes(AgentVaultVariableReferenceField.CredentialUsername);
  if (!usernameFromMembers && !write.secret?.username) {
    throw new BadRequestError({ message: NATIVE_BASIC_NEEDS_USERNAME_MESSAGE });
  }
};

export const REDIS_USER_NEEDS_PASSWORD_MESSAGE =
  'A Redis user other than "default" needs a password. Without one the proxy can\'t log in as that user and the agent would run as "default".';

// PAM's Redis handler sends AUTH only with a password, so a named user without one connects as "default", which on a
// stock Redis has no password and every permission. A {{variable}} username is stored as a reference, never "default".
export const isRedisUserMissingPassword = (username: string | undefined, password: string | undefined) =>
  (username ?? "").trim() !== "default" && !password;

// A password left to members is never empty, and a username left to them may name any user (it is absent from the
// secret, so it counts as named), so only the password being left to members skips the check.
export const assertRedisUserHasPassword = (write: TCredentialWrite) => {
  if (write.config.type !== AgentVaultCredentialType.Basic || write.secret === undefined) return;
  if (write.memberProvidedFields?.includes(AgentVaultVariableReferenceField.CredentialValue)) return;
  if (isRedisUserMissingPassword(write.secret?.username, write.secret?.password)) {
    throw new BadRequestError({ message: REDIS_USER_NEEDS_PASSWORD_MESSAGE });
  }
};

export const BASIC_NEEDS_A_HALF_MESSAGE =
  "A basic credential needs a username, a password, or both. Set one, or leave one to each member.";

// NULL, never an empty list, is what the column stores for a credential the admin sets in full. An OAuth sign-in left
// to members is `credential-value`, the field that holds the token.
export const memberFieldsOf = (credential: TAgentVaultCredentialInput): TAgentVaultMemberProvidedField[] | null => {
  if (
    credential.type === AgentVaultCredentialType.Passthrough ||
    credential.type === AgentVaultCredentialType.SshKey ||
    credential.type === AgentVaultCredentialType.GitHubApp
  ) {
    return null;
  }
  const fields = [...new Set<TAgentVaultMemberProvidedField>(credential.memberProvidedFields ?? [])];
  return fields.length ? fields : null;
};

export const splitCredential = (credential: TAgentVaultCredentialInput): TCredentialWrite => {
  const memberProvidedFields = memberFieldsOf(credential);
  const isMemberProvided = (field: TAgentVaultMemberProvidedField) => Boolean(memberProvidedFields?.includes(field));

  switch (credential.type) {
    case AgentVaultCredentialType.Bearer: {
      const config = AgentVaultBearerConfigSchema.parse({
        headerName: credential.headerName,
        headerPrefix: credential.headerPrefix
      });
      if (isMemberProvided(AgentVaultVariableReferenceField.CredentialValue)) {
        return { config: { type: credential.type, ...config }, secret: null, memberProvidedFields };
      }
      if (credential.value === undefined) {
        throw new BadRequestError({
          message: "A bearer credential needs a token. Set one, or leave the token to each member."
        });
      }
      return {
        config: { type: credential.type, ...config },
        secret: { value: credential.value },
        memberProvidedFields
      };
    }
    case AgentVaultCredentialType.Basic: {
      const secret = Object.fromEntries(
        (
          [
            [AgentVaultVariableReferenceField.CredentialUsername, "username", credential.username],
            [AgentVaultVariableReferenceField.CredentialValue, "password", credential.password]
          ] as const
        ).flatMap(([field, key, value]) => (isMemberProvided(field) ? [] : [[key, value ?? ""]]))
      ) as Record<string, string>;
      if (!memberProvidedFields && !Object.values(secret).some(Boolean)) {
        throw new BadRequestError({ message: BASIC_NEEDS_A_HALF_MESSAGE });
      }
      return {
        config: { type: credential.type },
        secret: Object.keys(secret).length ? secret : null,
        memberProvidedFields
      };
    }
    case AgentVaultCredentialType.SshKey:
      assertNoSshKeyMemberFields(credential);
      return sshKeyWrite(credential);
    // Its tokens come from a completed authorization, never from the request.
    case AgentVaultCredentialType.OAuth:
      throw new BadRequestError({ message: OAUTH_NEEDS_AUTHORIZATION_MESSAGE });
    case AgentVaultCredentialType.Passthrough:
      return { config: { type: AgentVaultCredentialType.Passthrough }, secret: null, memberProvidedFields: null };
    case AgentVaultCredentialType.GitHubApp:
      return { config: credential, secret: null, memberProvidedFields: null };
    default: {
      const unknown: never = credential;
      throw new BadRequestError({ message: `Unknown credential type '${(unknown as { type: string }).type}'` });
    }
  }
};

// The member-provided fields a PATCH ends with: an omitted list keeps the stored one, except that an OAuth
// authorization is the admin's own sign-in, so it takes the sign-in back.
export const nextMemberFieldsOf = (credential: TAgentVaultCredentialUpdate, stored: TAgentVaultServices) => {
  if (
    credential.type !== stored.credentialType ||
    credential.type === AgentVaultCredentialType.Passthrough ||
    (credential.type === AgentVaultCredentialType.OAuth && (credential.authorizationId || credential.variable)) ||
    credential.type === AgentVaultCredentialType.SshKey ||
    credential.type === AgentVaultCredentialType.GitHubApp
  ) {
    return memberFieldsOf(credential);
  }
  if (credential.memberProvidedFields === undefined) {
    return (stored.memberProvidedFields as TAgentVaultMemberProvidedField[] | null | undefined) ?? null;
  }
  return memberFieldsOf(credential);
};

export const mergeCredential = (
  credential: TAgentVaultCredentialUpdate,
  stored: TAgentVaultServices,
  storedSecret: Record<string, string> | null
): TCredentialWrite => {
  if (credential.type === AgentVaultCredentialType.GitHubApp) return splitCredential(credential);
  if (credential.type === AgentVaultCredentialType.OAuth) {
    throw new BadRequestError({ message: OAUTH_NEEDS_AUTHORIZATION_MESSAGE });
  }
  if (credential.type !== stored.credentialType) {
    if (
      credential.type === AgentVaultCredentialType.Bearer &&
      credential.value === undefined &&
      !memberFieldsOf(credential)?.includes(AgentVaultVariableReferenceField.CredentialValue)
    ) {
      throw new BadRequestError({
        message:
          "Provide a new token when changing the credential type to bearer, or leave the token to each member. The stored secret belongs to the previous type"
      });
    }
    if (credential.type === AgentVaultCredentialType.SshKey && !credential.privateKey) {
      throw new BadRequestError({
        message:
          "Provide a private key when changing the credential type to SSH key. The stored secret belongs to the previous type"
      });
    }
    return splitCredential(credential);
  }

  if (credential.type === AgentVaultCredentialType.SshKey) {
    assertNoSshKeyMemberFields(credential);
    if (!sendsSshKeyPart(credential, stored)) {
      return {
        config: stored.credentialConfig as TAgentVaultCredentialConfig,
        secret: undefined,
        memberProvidedFields: null
      };
    }
    const keep = (part: (typeof SSH_KEY_PARTS)[number]) => {
      const sent = sentSshKeyPart(credential, part);
      return sent === undefined ? storedSecret?.[part] : sent;
    };
    return sshKeyWrite({
      username: keep("username"),
      privateKey: keep("privateKey"),
      certificate: keep("certificate")
    });
  }

  const prev = (stored.credentialConfig ?? {}) as { headerName?: string; headerPrefix?: string };
  const previousMemberFields = (stored.memberProvidedFields ?? []) as TAgentVaultMemberProvidedField[];
  const memberProvidedFields = nextMemberFieldsOf(credential, stored);
  const memberFieldsChanged = !sameMemberProvidedFields(memberProvidedFields, previousMemberFields);
  const isMemberProvided = (field: TAgentVaultMemberProvidedField) => Boolean(memberProvidedFields?.includes(field));

  // The schema only sees the member-provided list a request sends. One that leaves the list out keeps the stored
  // one, so a value for a field that list hands to members is refused here rather than dropped.
  const memberFieldOfKey: Record<string, TAgentVaultMemberProvidedField> =
    credential.type === AgentVaultCredentialType.Bearer
      ? { value: AgentVaultVariableReferenceField.CredentialValue }
      : {
          username: AgentVaultVariableReferenceField.CredentialUsername,
          password: AgentVaultVariableReferenceField.CredentialValue
        };
  const sentToMemberField = Object.entries(memberFieldOfKey).find(
    ([key, field]) => (credential as Record<string, unknown>)[key] !== undefined && isMemberProvided(field)
  );
  if (sentToMemberField) {
    throw new BadRequestError({
      message: `Leave '${sentToMemberField[0]}' out: '${sentToMemberField[1]}' is member provided, so each member sets it. To set it yourself, send memberProvidedFields without '${sentToMemberField[1]}'.`
    });
  }

  switch (credential.type) {
    case AgentVaultCredentialType.Bearer: {
      const config = {
        type: credential.type,
        headerName: credential.headerName ?? prev.headerName ?? "Authorization",
        headerPrefix: credential.headerPrefix ?? prev.headerPrefix ?? ""
      };
      if (isMemberProvided(AgentVaultVariableReferenceField.CredentialValue)) {
        return { config, secret: memberFieldsChanged ? null : undefined, memberProvidedFields };
      }
      if (credential.value !== undefined) {
        return { config, secret: { value: credential.value }, memberProvidedFields };
      }
      if (memberFieldsChanged) {
        throw new BadRequestError({
          message: "Provide a token when you stop leaving it to each member. Nothing is stored for it yet."
        });
      }
      return { config, secret: undefined, memberProvidedFields };
    }
    case AgentVaultCredentialType.Basic: {
      if (!rewritesBasicSecret(credential, memberFieldsChanged)) {
        return { config: { type: credential.type }, secret: undefined, memberProvidedFields };
      }
      // A half taken back from members has nothing sealed to keep, so it starts empty.
      const kept = new Set<string>(keptBasicHalves(credential, memberProvidedFields, previousMemberFields));
      const secret = Object.fromEntries(
        BASIC_HALVES.flatMap(([field, key]) => {
          if (isMemberProvided(field)) return [];
          const sent = credential[key];
          if (sent !== undefined) return [[key, sent]];
          return [[key, kept.has(key) ? (storedSecret?.[key] ?? "") : ""]];
        })
      ) as Record<string, string>;
      if (!memberProvidedFields && !Object.values(secret).some(Boolean)) {
        throw new BadRequestError({ message: BASIC_NEEDS_A_HALF_MESSAGE });
      }
      return {
        config: { type: credential.type },
        secret: Object.keys(secret).length ? secret : null,
        memberProvidedFields
      };
    }
    case AgentVaultCredentialType.Passthrough:
      return { config: { type: AgentVaultCredentialType.Passthrough }, secret: null, memberProvidedFields: null };
    default: {
      const unknown: never = credential;
      throw new BadRequestError({ message: `Unknown credential type '${(unknown as { type: string }).type}'` });
    }
  }
};

// Whether an update's write keeps an admin half it left out, which it can only read from the sealed secret.
export const needsStoredSecretFor = (credential: TAgentVaultCredentialUpdate, service: TAgentVaultServices) => {
  if (credential.type === AgentVaultCredentialType.SshKey) {
    return (
      service.credentialType === AgentVaultCredentialType.SshKey &&
      Boolean(service.encryptedCredential) &&
      sendsSshKeyPart(credential, service) &&
      SSH_KEY_PARTS.some((part) => credential[part] === undefined)
    );
  }
  if (credential.type !== AgentVaultCredentialType.Basic) return false;
  if (service.credentialType !== AgentVaultCredentialType.Basic || !service.encryptedCredential) return false;
  const previousMemberFields = (service.memberProvidedFields ?? []) as TAgentVaultMemberProvidedField[];
  const nextMemberFields = nextMemberFieldsOf(credential, service);
  const memberFieldsChanged = !sameMemberProvidedFields(nextMemberFields, previousMemberFields);
  return (
    rewritesBasicSecret(credential, memberFieldsChanged) &&
    keptBasicHalves(credential, nextMemberFields, previousMemberFields).length > 0
  );
};

// Each member's sign-in is bound to the service's server, issuer, client and provider endpoints, so a change to any of
// them, or a new client secret, ends every member's connection: their tokens can't be refreshed through anything else.
// Settings are compared only when both sides have them: an MCP service that gains settings keeps its members while the
// rest stays the same. Scopes and the client name don't count. The client stays the same only while its secret would
// still go where it went before, so a moved token endpoint makes it another client.
export const memberOauthChangeOf = ({
  next,
  stored,
  clientSecretSent,
  target,
  storedTarget
}: {
  next: TAgentVaultOauthMemberConfig;
  stored: TAgentVaultOauthMemberConfig | undefined;
  clientSecretSent: boolean;
  target: TOauthService;
  storedTarget: TOauthService;
}) => {
  // An MCP service saved before settings were kept discovers its provider with the client it holds.
  const storedSettings =
    stored?.settings ??
    (stored?.registration === AgentVaultOauthRegistration.Manual
      ? toOauthVariableSettings({ clientId: stored.clientId ?? undefined })
      : undefined);
  const sameClient =
    stored !== undefined &&
    next.registration === stored.registration &&
    next.clientId === stored.clientId &&
    next.issuer === stored.issuer &&
    !(
      next.settings &&
      storedSettings &&
      isServiceOauthClientChanged(
        { settings: storedSettings, service: storedTarget },
        { settings: next.settings, service: target }
      )
    );
  const settingsChanged = Boolean(
    next.settings &&
    storedSettings &&
    oauthServiceSignInFingerprintOf(next.settings, target) !==
      oauthServiceSignInFingerprintOf(storedSettings, storedTarget)
  );
  return {
    sameClient,
    membersRebound: !sameClient || clientSecretSent || next.serverUrl !== stored?.serverUrl || settingsChanged
  };
};

// Which saved personal values an admin's save deletes: a new credential type, no member fields left, or a member
// sign-in rebound to something else drops all of them, and a field the admin takes back drops that field's.
export const personalValuesToClearOf = ({
  credentialTypeChanged,
  memberFieldsChanged,
  nextMemberFields,
  oauthMembersRebound
}: {
  credentialTypeChanged: boolean;
  memberFieldsChanged: boolean;
  nextMemberFields: TAgentVaultMemberProvidedField[] | null;
  oauthMembersRebound: boolean;
}): "none" | "all" | "fields-taken-back" => {
  if (credentialTypeChanged || oauthMembersRebound) return "all";
  if (!memberFieldsChanged) return "none";
  if (!nextMemberFields?.length) return "all";
  return "fields-taken-back";
};
