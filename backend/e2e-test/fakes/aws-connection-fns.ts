import type {
  TAwsConnectionConfig,
  validateAwsConnectionCredentials as realValidateAwsConnectionCredentials,
  getAwsAccountId as realGetAwsAccountId,
  getAwsConnectionConfig as realGetAwsConnectionConfig
} from "@app/domains/platform/app-connections/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { BadRequestError } from "@app/lib/errors";

import { AWSRegion } from "../../src/domains/platform/app-connections/ce/models/app-connection-enums";

// AWS itself is not under test in the secret sync specs, so the whole provider is replaced.
// Wired up by test.alias in vitest.e2e.config.mts. Nothing under src/ references this file.
//
// The two pure exports and the region enum come from the real files through these relative paths
// deliberately: the aliases key on the specifiers the domain itself uses for aws-connection-fns, so
// this path is not aliased and does not resolve back to this file, and it does not load the domain's
// module while that module is still loading this fake.
export {
  buildAwsConnectionConfig,
  getAwsConnectionListItem
} from "../../src/domains/platform/app-connections/ce/clients/aws/aws-connection-fns";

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

  // What getAwsAccountId reports. null reproduces the real module's behavior when STS fails.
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

// Mirrors the real access-key branch, which hands back whatever the connection carries and
// makes no request. The assume-role branch is the one that calls STS, and no spec uses it.
export const getAwsConnectionConfig = (
  appConnection: TAwsConnectionConfig,
  _instanceConfigService: TInstanceConfigService,
  region = AWSRegion.US_EAST_1
) => {
  if (state.configError) return Promise.reject(new BadRequestError({ message: state.configError }));
  const { credentials } = appConnection;

  return Promise.resolve({
    region,
    credentials: {
      accessKeyId: "accessKeyId" in credentials ? credentials.accessKeyId : "fake-access-key-id",
      secretAccessKey: "secretAccessKey" in credentials ? credentials.secretAccessKey : "fake-secret-access-key",
      sessionToken: undefined as string | undefined
    }
  });
};

export const validateAwsConnectionCredentials = (appConnection: TAwsConnectionConfig) => {
  if (state.validationError) {
    // Same error type as the real module, so a spec can assert on the status and message.
    throw new BadRequestError({ message: `Unable to validate connection: ${state.validationError}` });
  }

  return Promise.resolve(appConnection.credentials);
};

// Takes no argument on purpose: callers pass a connection and JavaScript ignores it, while a
// zero-argument function still satisfies the real signature structurally.
export const getAwsAccountId = (): Promise<string | null> => Promise.resolve(state.accountId);

// Nothing forces a module replaced by an alias to match the module it replaces, so a signature
// change in the real provider would otherwise leave this fake quietly wrong. This assignment
// fails type-checking instead.
export const assertFakeMatchesRealProvider: {
  validateAwsConnectionCredentials: typeof realValidateAwsConnectionCredentials;
  getAwsAccountId: typeof realGetAwsAccountId;
  getAwsConnectionConfig: typeof realGetAwsConnectionConfig;
} = {
  validateAwsConnectionCredentials,
  getAwsAccountId,
  getAwsConnectionConfig
};
