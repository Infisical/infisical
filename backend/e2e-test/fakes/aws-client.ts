import type { TAwsConnectionConfig } from "@app/domains/platform/app-connections/ce/module";
import { BadRequestError } from "@app/lib/errors";

import type { AwsClient as RealAwsClient } from "../../src/domains/platform/app-connections/ce/clients/aws/client";
import { AWSRegion } from "../../src/domains/platform/app-connections/ce/models/app-connection-enums";

// AWS itself is not under test in the secret sync specs, so the whole provider is replaced.
// Wired up by test.alias in vitest.e2e.config.mts. Nothing under src/ references this file.
//
// Relative paths on purpose: the aliases only match the domain's own specifiers, so these don't loop back
// into this fake or load the domain module while it's still loading us.
export {
  awsConnectionOption,
  buildAwsConnectionConfig
} from "../../src/domains/platform/app-connections/ce/clients/aws/client";
export type {
  TAwsListenerInfo,
  TAwsLoadBalancerInfo
} from "../../src/domains/platform/app-connections/ce/clients/aws/client";

const DEFAULT_ACCOUNT_ID = "000000000000";

type TFakeAwsConnectionState = {
  accountId: string | null;
  validationError: string | null;
  configError: string | null;
};

// Shared through globalThis for the same reason as the Parameter Store fake: the alias makes
// this module reachable by more than one specifier, so it can be instantiated twice, and a
// spec would then configure a copy the server never reads.
const globalScope = globalThis as typeof globalThis & {
  infisicalFakeAwsConnection?: TFakeAwsConnectionState;
};

globalScope.infisicalFakeAwsConnection ??= {
  accountId: DEFAULT_ACCOUNT_ID,
  validationError: null,
  configError: null
};

const state = globalScope.infisicalFakeAwsConnection;

// Behavior a spec can change. Every field resets between test files, so a spec never inherits
// another's configuration. See e2e-test/setup/reset-fakes.ts.
export const fakeAwsConnection = {
  reset: () => {
    state.accountId = DEFAULT_ACCOUNT_ID;
    state.validationError = null;
    state.configError = null;
  },

  // What AwsClient.getAccountId reports. null reproduces the real module's behavior when STS fails.
  returnsAccountId: (accountId: string | null) => {
    state.accountId = accountId;
  },

  // Make credential validation reject, as the real provider does for bad credentials.
  // Pass null to go back to accepting.
  failsValidationWith: (message: string | null) => {
    state.validationError = message;
  },

  // Make loading the connection's credentials reject, as the real provider does when AWS refuses to
  // let Infisical assume the role. Pass null to go back to accepting.
  failsConfigWith: (message: string | null) => {
    state.configError = message;
  }
};

// The AWS connection routes' lookups (KMS keys, IAM users, load balancers) import the real client by a specifier
// the aliases leave alone, so only the methods the rest of the server calls are faked here. Callers also pass the
// instance config service, which the fake has no use for.
export class AwsClient {
  constructor(private readonly connection: TAwsConnectionConfig) {}

  // Mirrors the real access-key branch, which hands back whatever the connection carries and
  // makes no request. The assume-role branch is the one that calls STS, and no spec uses it.
  getConfig(region = AWSRegion.US_EAST_1) {
    if (state.configError) return Promise.reject(new BadRequestError({ message: state.configError }));
    const { credentials } = this.connection;

    return Promise.resolve({
      region,
      credentials: {
        accessKeyId: "accessKeyId" in credentials ? credentials.accessKeyId : "fake-access-key-id",
        secretAccessKey: "secretAccessKey" in credentials ? credentials.secretAccessKey : "fake-secret-access-key",
        sessionToken: undefined as string | undefined
      }
    });
  }

  validateCredentials() {
    if (state.validationError) {
      // Same error type as the real module, so a spec can assert on the status and message.
      throw new BadRequestError({ message: `Unable to validate connection: ${state.validationError}` });
    }

    return Promise.resolve(this.connection.credentials);
  }

  // eslint-disable-next-line class-methods-use-this
  getAccountId(): Promise<string | null> {
    return Promise.resolve(state.accountId);
  }
}

// Nothing forces a module replaced by an alias to match the module it replaces, so a signature
// change in the real provider would otherwise leave this fake quietly wrong. This assignment
// fails type-checking instead.
export const assertFakeMatchesRealProvider: Pick<RealAwsClient, "getConfig" | "validateCredentials" | "getAccountId"> =
  AwsClient.prototype;
