import { authenticator } from "otplib";

import { TUsers } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TKmsRootKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { MfaMethod } from "@app/lib/auth/actor-types";

import { MfaPolicy, TMfaPolicyOrg } from "../../models/mfa-policy";
import { RecoveryCodeSet, TRecoveryCodeCipher } from "../../models/recovery-code-set";
import { User } from "../../models/user";
import {
  TMfaChallengeCache,
  TMfaStores,
  TRecoveryCodeStore,
  TTotpFactorStore,
  TUserStore,
  TWebAuthnCredentialStore
} from "../dependencies";

const TOTP_ISSUER = "Infisical";

export type TMfaFactorConfig = {
  // Email codes need SMTP to deliver them (self-hosted instances may not have it).
  isSmtpConfigured: boolean;
};

export type TMfaUserRef = { id: string; email?: string | null };

export type TMfaActivation = { user: TUsers; recoveryCodes: string[] };

export type TMfaFactorService = {
  // The strongest first; email counts when the account has an address and SMTP can deliver to it.
  getEnrolledMethods(user: TMfaUserRef): Promise<MfaMethod[]>;
  // Enables MFA with a fresh recovery code set, returned once. Email needs no enrollment, so this doubles as first-time
  // setup; the other methods must already be configured.
  activateMfa(input: { userId: string; selectedMfaMethod?: MfaMethod }): Promise<TMfaActivation>;
  // Keeps enrolled factors, wipes the recovery codes so they never outlive the enabled state.
  deactivateMfa(input: { userId: string }): Promise<TUsers>;
  setSelectedMethod(input: { userId: string; selectedMfaMethod: MfaMethod }): Promise<TUsers>;
  // The root orgs the user belongs to that enforce MFA.
  findEnforcingOrgs(userId: string): Promise<TMfaPolicyOrg[]>;
  // MFA cannot be turned off while an org the user belongs to enforces it.
  assertDisableAllowed(userId: string): Promise<void>;
  // When nothing requires MFA, sign-in is password-only and a step-up protects nothing: the same session could enroll
  // and enable its own factor. Every org counts, not just the current one.
  isStepUpRequired(userId: string): Promise<boolean>;
  // The method to select once the removed one is gone, or null when the selection is unaffected. Refuses when MFA is
  // enabled and nothing else would be usable.
  resolveMethodAfterRemoval(userId: string, removedMethod: MfaMethod): Promise<MfaMethod | null>;
  assertFactorRemovable(userId: string, method: MfaMethod): Promise<void>;
  // Runs `deleteFactor` and, when the removed method was the selected one, selects its replacement, in one transaction.
  // `reselect: false` skips the replacement (another factor of the same method is left).
  removeFactor(input: {
    userId: string;
    method: MfaMethod;
    reselect: boolean;
    deleteFactor: (stores: TMfaStores) => Promise<void>;
  }): Promise<void>;
  getTotpConfig(userId: string): Promise<{ isVerified: boolean }>;
  registerTotp(userId: string): Promise<{ otpUrl: string }>;
  verifyTotpConfig(input: { userId: string; totp: string }): Promise<{ success: boolean }>;
  // Each code is good once, within the +-30s window.
  verifyTotp(input: { userId: string; totp: string }): Promise<void>;
  deleteTotp(userId: string): Promise<void>;
  getRecoveryCodes(userId: string): Promise<string[]>;
  // Whether an unspent code is left. Read the set, never isMfaEnabled: an account that set up an authenticator
  // app for an org that requires MFA can hold codes with its own MFA setting off.
  hasRecoveryCodes(userId: string): Promise<boolean>;
  // Spends the code; concurrent attempts with the same code take turns.
  consumeRecoveryCode(input: { userId: string; recoveryCode: string }): Promise<void>;
  // A completely new set, invalidating the old one, returned once.
  rotateRecoveryCodes(input: { userId: string }): Promise<string[]>;
};

export class MfaFactorService implements TMfaFactorService {
  constructor(
    private readonly userStore: TUserStore,
    private readonly totpFactorStore: TTotpFactorStore,
    private readonly webAuthnCredentialStore: TWebAuthnCredentialStore,
    private readonly recoveryCodeStore: TRecoveryCodeStore,
    private readonly transactionRunner: TTransactionRunner<TMfaStores>,
    private readonly mfaChallengeCache: TMfaChallengeCache,
    private readonly kmsRootKeyService: TKmsRootKeyService,
    private readonly organizationsService: TOrganizationsService,
    private readonly config: TMfaFactorConfig
  ) {}

  private cipher(): TRecoveryCodeCipher {
    return {
      encrypt: this.kmsRootKeyService.encryptWithRootKey(),
      decrypt: this.kmsRootKeyService.decryptWithRootKey()
    };
  }

  private async isMethodConfigured(user: TMfaUserRef, method: MfaMethod): Promise<boolean> {
    if (method === MfaMethod.EMAIL) return Boolean(user.email) && this.config.isSmtpConfigured;
    if (method === MfaMethod.TOTP) return this.totpFactorStore.hasVerifiedFactor(user.id);
    return (await this.webAuthnCredentialStore.listByUser(user.id)).length > 0;
  }

  async getEnrolledMethods(user: TMfaUserRef): Promise<MfaMethod[]> {
    const priority = MfaPolicy.methodPriority;
    const configured = await Promise.all(priority.map((method) => this.isMethodConfigured(user, method)));
    return priority.filter((_, index) => configured[index]);
  }

  private async assertMethodConfigured(userId: string, method: MfaMethod): Promise<void> {
    if (method === MfaMethod.EMAIL) {
      if (!this.config.isSmtpConfigured) {
        throw new RuleViolationError({
          message: "Cannot use email two-factor authentication because SMTP is not configured for this instance"
        });
      }
    } else if (method === MfaMethod.TOTP) {
      if (!(await this.totpFactorStore.hasVerifiedFactor(userId))) {
        throw new RuleViolationError({
          message: "Cannot select an authenticator app without a verified authenticator configured"
        });
      }
    } else if (method === MfaMethod.WEBAUTHN) {
      if ((await this.webAuthnCredentialStore.listByUser(userId)).length === 0) {
        throw new RuleViolationError({ message: "Cannot select a passkey without a registered passkey" });
      }
    }
  }

  async activateMfa({
    userId,
    selectedMfaMethod
  }: {
    userId: string;
    selectedMfaMethod?: MfaMethod;
  }): Promise<TMfaActivation> {
    const user = await this.userStore.findById(userId);
    if (!user) throw new RuleViolationError({ name: "Failed to enable MFA", message: "The request is invalid" });

    const method = selectedMfaMethod ?? user.selectedMfaMethod ?? MfaMethod.EMAIL;
    user.enableMfa(method);
    await this.assertMethodConfigured(userId, method);

    const { set, codes } = RecoveryCodeSet.generate(userId, this.cipher());
    const saved = await this.transactionRunner.run(async ({ stores }) => {
      await stores.recoveryCodeStore.replace(set);
      return stores.userStore.saveMfaActivation(user);
    });
    return { user: saved.toJSON(), recoveryCodes: codes };
  }

  async findEnforcingOrgs(userId: string): Promise<TMfaPolicyOrg[]> {
    return this.organizationsService.listMfaEnforcingOrgs(userId);
  }

  async assertDisableAllowed(userId: string): Promise<void> {
    if ((await this.findEnforcingOrgs(userId)).length > 0) {
      throw new PermissionDeniedError({
        message: "Two-factor authentication is required by your organization and cannot be disabled"
      });
    }
  }

  async isStepUpRequired(userId: string): Promise<boolean> {
    const user = await this.userStore.findById(userId);
    if (user?.isMfaEnabled) return true;
    return (await this.findEnforcingOrgs(userId)).length > 0;
  }

  async deactivateMfa({ userId }: { userId: string }): Promise<TUsers> {
    const user = await this.userStore.findById(userId);
    if (!user) throw new RuleViolationError({ name: "Failed to disable MFA", message: "The request is invalid" });

    await this.assertDisableAllowed(userId);

    user.disableMfa();
    const saved = await this.transactionRunner.run(async ({ stores }) => {
      const updated = await stores.userStore.saveMfaEnabled(user);
      await stores.recoveryCodeStore.deleteByUser(userId);
      return updated;
    });
    return saved.toJSON();
  }

  async setSelectedMethod({
    userId,
    selectedMfaMethod
  }: {
    userId: string;
    selectedMfaMethod: MfaMethod;
  }): Promise<TUsers> {
    const user = await this.userStore.findById(userId);
    if (!user) throw new RuleViolationError({ name: "Failed to update MFA method", message: "The request is invalid" });

    await this.assertMethodConfigured(userId, selectedMfaMethod);

    user.selectMfaMethod(selectedMfaMethod);
    return (await this.userStore.saveSelectedMfaMethod(user)).toJSON();
  }

  private async findReselection(
    userId: string,
    removedMethod: MfaMethod
  ): Promise<{ user: User; method: MfaMethod } | null> {
    const user = await this.userStore.findById(userId);
    if (!user || user.selectedMfaMethod !== removedMethod) return null;

    const replacement = (await this.getEnrolledMethods(user)).find((method) => method !== removedMethod);
    if (replacement) return { user, method: replacement };

    if (user.isMfaEnabled) {
      throw new RuleViolationError({
        message:
          "Cannot remove your only usable two-factor method while two-factor authentication is enabled. Set up a passkey or authenticator app first, or disable two-factor authentication."
      });
    }
    return { user, method: MfaMethod.EMAIL };
  }

  async resolveMethodAfterRemoval(userId: string, removedMethod: MfaMethod): Promise<MfaMethod | null> {
    return (await this.findReselection(userId, removedMethod))?.method ?? null;
  }

  async assertFactorRemovable(userId: string, method: MfaMethod): Promise<void> {
    await this.resolveMethodAfterRemoval(userId, method);
  }

  async removeFactor({
    userId,
    method,
    reselect,
    deleteFactor
  }: {
    userId: string;
    method: MfaMethod;
    reselect: boolean;
    deleteFactor: (stores: TMfaStores) => Promise<void>;
  }): Promise<void> {
    const reselection = reselect ? await this.findReselection(userId, method) : null;
    await this.transactionRunner.run(async ({ stores }) => {
      await deleteFactor(stores);
      if (reselection) {
        reselection.user.selectMfaMethod(reselection.method);
        await stores.userStore.saveSelectedMfaMethod(reselection.user);
      }
    });
  }

  async getTotpConfig(userId: string): Promise<{ isVerified: boolean }> {
    const factor = await this.totpFactorStore.findByUser(userId);
    if (!factor) throw new EntityNotFoundError({ message: "TOTP configuration not found" });
    factor.assertVerified();
    return { isVerified: factor.isVerified };
  }

  async registerTotp(userId: string): Promise<{ otpUrl: string }> {
    const user = await this.userStore.findById(userId);
    if (!user) throw new EntityNotFoundError({ message: "User not found" });

    const encryptedSecret = this.kmsRootKeyService.encryptWithRootKey()(Buffer.from(authenticator.generateSecret()));
    const factor = await this.transactionRunner.run(async ({ stores }) => {
      const existing = await stores.totpFactorStore.findByUser(userId);
      if (existing?.isVerified) {
        throw new RuleViolationError({ message: "TOTP configuration for user already exists" });
      }
      return existing ?? stores.totpFactorStore.insert({ userId, encryptedSecret });
    });

    const secret = factor.secret(this.kmsRootKeyService.decryptWithRootKey());
    return { otpUrl: authenticator.keyuri(user.username, TOTP_ISSUER, secret) };
  }

  async verifyTotpConfig({ userId, totp }: { userId: string; totp: string }): Promise<{ success: boolean }> {
    const factor = await this.totpFactorStore.findByUser(userId);
    if (!factor) throw new EntityNotFoundError({ message: "TOTP configuration not found" });
    if (factor.isVerified) throw new RuleViolationError({ message: "TOTP configuration has already been verified" });

    if (!factor.matches(totp, this.kmsRootKeyService.decryptWithRootKey()))
      throw new RuleViolationError({ message: "Invalid TOTP token" });

    factor.markVerified();
    await this.totpFactorStore.saveVerified(factor);
    return { success: true };
  }

  async verifyTotp({ userId, totp }: { userId: string; totp: string }): Promise<void> {
    const factor = await this.totpFactorStore.findByUser(userId);
    if (!factor) throw new EntityNotFoundError({ message: "TOTP configuration not found" });
    factor.assertVerified();

    if (!factor.matches(totp, this.kmsRootKeyService.decryptWithRootKey()))
      throw new PermissionDeniedError({ message: "Invalid TOTP" });

    if (!(await this.mfaChallengeCache.claimTotpCode(userId, totp))) {
      throw new PermissionDeniedError({ message: "Invalid TOTP" });
    }
  }

  async deleteTotp(userId: string): Promise<void> {
    const factor = await this.totpFactorStore.findByUser(userId);
    if (!factor) throw new EntityNotFoundError({ message: "TOTP configuration not found" });

    await this.removeFactor({
      userId,
      method: MfaMethod.TOTP,
      reselect: true,
      deleteFactor: (stores) => stores.totpFactorStore.delete(factor)
    });
  }

  async getRecoveryCodes(userId: string): Promise<string[]> {
    const set = await this.recoveryCodeStore.findByUser(userId);
    if (!set) throw new EntityNotFoundError({ message: "Recovery codes not found" });
    return set.codes(this.cipher());
  }

  async hasRecoveryCodes(userId: string): Promise<boolean> {
    const set = await this.recoveryCodeStore.findByUser(userId);
    return Boolean(set && set.codes(this.cipher()).length > 0);
  }

  async consumeRecoveryCode({ userId, recoveryCode }: { userId: string; recoveryCode: string }): Promise<void> {
    const cipher = this.cipher();
    await this.transactionRunner.run(async ({ stores }) => {
      const set = await stores.recoveryCodeStore.findByUserForUpdate(userId);
      if (!set) throw new EntityNotFoundError({ message: "Recovery codes not found" });
      set.consume(recoveryCode, cipher);
      await stores.recoveryCodeStore.save(set);
    });
  }

  async rotateRecoveryCodes({ userId }: { userId: string }): Promise<string[]> {
    const user = await this.userStore.findById(userId);
    if (!user?.isMfaEnabled) {
      throw new RuleViolationError({
        message: "Cannot regenerate recovery codes: MFA is not enabled for this account"
      });
    }
    const { set, codes } = RecoveryCodeSet.generate(userId, this.cipher());
    await this.recoveryCodeStore.replace(set);
    return codes;
  }
}
