import { RuleViolationError } from "@app/domains/lib/errors";

// The web app and the CLI match on these names.
export enum InstanceSetupErrorName {
  InvalidSetupToken = "SUPER_ADMIN_INVALID_SETUP_TOKEN",
  AlreadySetUp = "SUPER_ADMIN_INSTANCE_ALREADY_SET_UP"
}

const DEFAULT_ORGANIZATION_NAME = "Admin Org";

type TEntry = "console" | "bootstrap";

// How a fresh instance gets its first admin and organization. The setup page and the bootstrap endpoint (`infisical
// bootstrap`) run the same flow; what differs between them is answered here.
export class InstanceSetupPlan {
  private constructor(
    private readonly entry: TEntry,
    readonly email: string,
    readonly password: string,
    readonly firstName: string,
    readonly lastName: string | undefined,
    readonly organizationName: string,
    readonly setupToken: string | undefined
  ) {}

  // The setup page: a person names themselves and is signed in afterwards.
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
    // INITIAL_ORGANIZATION_NAME, used when the person names no organization.
    defaultOrganizationName?: string;
    setupToken?: string;
  }): InstanceSetupPlan {
    return new InstanceSetupPlan(
      "console",
      InstanceSetupPlan.normalizeEmail(email),
      password,
      firstName,
      lastName,
      organizationName ?? defaultOrganizationName ?? DEFAULT_ORGANIZATION_NAME,
      setupToken
    );
  }

  // The bootstrap endpoint: automation gets an admin machine identity and its token to keep configuring with.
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
      "bootstrap",
      InstanceSetupPlan.normalizeEmail(email),
      password,
      "Admin",
      "User",
      organizationName ?? DEFAULT_ORGANIZATION_NAME,
      setupToken
    );
  }

  private static normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  get createsAdminIdentity(): boolean {
    return this.entry === "bootstrap";
  }

  get signsAdminIn(): boolean {
    return this.entry === "console";
  }

  // Automation sets its own password policy; a person choosing one on the setup page is checked.
  get checksBreachedPassword(): boolean {
    return this.entry === "console";
  }

  // The bootstrap endpoint has always refused an address any account holds as its email, the setup page one held as
  // a username.
  get duplicateMatch(): "username" | "email" {
    return this.entry === "console" ? "username" : "email";
  }

  get needsKeyPlaceholder(): boolean {
    return this.entry === "bootstrap";
  }

  get signupMethod(): "admin_init" | "admin_bootstrap" {
    return this.entry === "console" ? "admin_init" : "admin_bootstrap";
  }

  alreadySetUp(): RuleViolationError {
    return new RuleViolationError({
      name: InstanceSetupErrorName.AlreadySetUp,
      message: this.entry === "console" ? "Admin account has already been set up" : "Instance has already been set up"
    });
  }

  duplicateAccount(): RuleViolationError {
    return new RuleViolationError({
      name: this.entry === "console" ? "Admin sign up" : "Instance initialization",
      message: "User already exists"
    });
  }
}
