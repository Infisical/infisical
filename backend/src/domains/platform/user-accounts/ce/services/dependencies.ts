import { TUserActions, TUsers } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { SecretsActivation } from "../models/secrets-activation";
import { User } from "../models/user";

// The account as the user sees it: the row without the password hash, with the user's key material.
export type TUserProfile = Omit<TUsers, "hashedPassword"> & {
  hashedPassword: null;
  encryptionVersion: 2;
  publicKey?: string | null;
  encryptedPrivateKey?: string | null;
  iv?: string | null;
  tag?: string | null;
  salt?: string | null;
  protectedKey?: string | null;
  protectedKeyIV?: string | null;
  protectedKeyTag?: string | null;
};

// One user row sharing an email, with the root and sub-orgs it is a member of.
export type TUserAccount = TUsers & { organizations: { name: string; slug: string }[] };

export type TUserStore = {
  findById(userId: string, options?: TReadOptions): Promise<User | null>;
  // Case-sensitive, as usernames are stored.
  findByUsername(username: string, options?: TReadOptions): Promise<User | null>;
  findProfile(userId: string, options?: TReadOptions): Promise<Omit<TUserProfile, "encryptionVersion"> | null>;
  // Every user row with this email, each with the orgs it belongs to.
  listAccountsByEmail(email: string, options?: TReadOptions): Promise<TUserAccount[]>;
  // Write only the columns the change touched: legacy code still writes the rest of the row.
  saveName(user: User): Promise<User>;
  saveAuthMethods(user: User): Promise<User>;
};

export type TUserActionStore = {
  find(input: { userId: string; action: string }, options?: TReadOptions): Promise<TUserActions | null>;
  insert(input: { userId: string; action: string }): Promise<TUserActions>;
};

export type TSecretsActivationStore = {
  // Locks the row, so concurrent checks for the same user and org take turns.
  findForUpdate(input: { userId: string; orgId: string }): Promise<SecretsActivation | null>;
  // A row inserted meanwhile for the same user and org is overwritten.
  upsert(activation: SecretsActivation): Promise<SecretsActivation>;
  save(activation: SecretsActivation): Promise<SecretsActivation>;
};

export type TUserActionStores = {
  userActionStore: TUserActionStore;
  locks: TStoreLocks;
};

export type TSecretsActivationStores = {
  secretsActivationStore: TSecretsActivationStore;
  locks: TStoreLocks;
};

// Pylon, where in-app wishes are filed.
export type TUserEngagementClient = {
  isConfigured(): boolean;
  fileWish(wish: {
    title: string;
    bodyHtml: string;
    requesterEmail: string | null;
    requesterName: string;
  }): Promise<void>;
};
