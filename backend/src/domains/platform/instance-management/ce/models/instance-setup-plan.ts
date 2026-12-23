import { RuleViolationError } from "@app/domains/lib/errors";
import { EmailAddress } from "@app/domains/platform/user-accounts/ce/module";

// The web app and the CLI match on these names.
export enum InstanceSetupErrorName {
  InvalidSetupToken = "SUPER_ADMIN_INVALID_SETUP_TOKEN",
  AlreadySetUp = "SUPER_ADMIN_INSTANCE_ALREADY_SET_UP"
}

const DEFAULT_ORGANIZATION_NAME = "Admin Org";

type TSetupEntry = {
  signupMethod: "admin_init" | "admin_bootstrap";
  checksBreachedPassword: boolean;
  // Legacy quirk: bootstrap matches existing accounts by email, the setup page by username.
  duplicateMatch: "username" | "email";
  needsKeyPlaceholder: boolean;
  alreadySetUpMessage: string;
  duplicateAccountName: string;
};

const CONSOLE: TSetupEntry = {
  signupMethod: "admin_init",
  // Only a person picking a password on the setup page gets the breach check.
  checksBreachedPassword: true,
  duplicateMatch: "username",
  needsKeyPlaceholder: false,
  alreadySetUpMessage: "Admin account has already been set up",
  duplicateAccountName: "Admin sign up"
};

const BOOTSTRAP: TSetupEntry = {
  signupMethod: "admin_bootstrap",
  checksBreachedPassword: false,
  duplicateMatch: "email",
  needsKeyPlaceholder: true,
  alreadySetUpMessage: "Instance has already been set up",
  duplicateAccountName: "Instance initialization"
};

// The first admin and org of an instance. The setup page and `infisical bootstrap` differ only by their entry above.
export class InstanceSetupPlan {
  private constructor(
    private readonly entry: TSetupEntry,
    readonly email: string,
    readonly password: string,
    readonly firstName: string,
    readonly lastName: string | undefined,
    readonly organizationName: string,
    readonly setupToken: string | undefined
  ) {}

  // Setup page: a person signs up and gets signed in.
  static forConsole({
    email,
    password,
    firstName,
    lastName,
    organizationName,
    defaultOrganizationName,
    setupToken
  }: {
    email: string;
    password: string;
    firstName: string;
    lastName?: string;
    organizationName?: string;
    // INITIAL_ORGANIZATION_NAME, the fallback when no name is given.
    defaultOrganizationName?: string;
    setupToken?: string;
  }): InstanceSetupPlan {
    return new InstanceSetupPlan(
      CONSOLE,
      EmailAddress.normalize(email),
      password,
      firstName,
      lastName,
      organizationName ?? defaultOrganizationName ?? DEFAULT_ORGANIZATION_NAME,
      setupToken
    );
  }

  // Bootstrap: automation gets an admin machine identity and its token.
  static forBootstrap({
    email,
    password,
    organizationName,
    setupToken
  }: {
    email: string;
    password: string;
    organizationName?: string;
    setupToken?: string;
  }): InstanceSetupPlan {
    return new InstanceSetupPlan(
      BOOTSTRAP,
      EmailAddress.normalize(email),
      password,
      "Admin",
      "User",
      organizationName ?? DEFAULT_ORGANIZATION_NAME,
      setupToken
    );
  }

  get signupMethod(): "admin_init" | "admin_bootstrap" {
    return this.entry.signupMethod;
  }

  get checksBreachedPassword(): boolean {
    return this.entry.checksBreachedPassword;
  }

  get duplicateMatch(): "username" | "email" {
    return this.entry.duplicateMatch;
  }

  get needsKeyPlaceholder(): boolean {
    return this.entry.needsKeyPlaceholder;
  }

  alreadySetUp(): RuleViolationError {
    return new RuleViolationError({
      name: InstanceSetupErrorName.AlreadySetUp,
      message: this.entry.alreadySetUpMessage
    });
  }

  duplicateAccount(): RuleViolationError {
    return new RuleViolationError({ name: this.entry.duplicateAccountName, message: "User already exists" });
  }
}
