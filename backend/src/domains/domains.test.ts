import { crypto } from "@app/lib/crypto/cryptography";

import { createDomains, startStandaloneKmsCore } from "./domains";
import { Meter } from "./platform/license/ce/module";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

// KMS Core reads the root key from the database on build, and this test has no database.
const kmsCoreEe = vi.hoisted(() => ({
  create: vi.fn<(deps: { providers?: unknown }) => Promise<{ hooks: object }>>(async () => ({ hooks: {} })),
  defaultProviders: vi.fn<(options: unknown) => object>(() => ({})),
  standaloneProviders: vi.fn(() => ({}))
}));
vi.mock("./platform/kms-core/ee/module", () => ({
  KmsCoreEeModule: { create: kmsCoreEe.create },
  defaultExternalKmsProviders: kmsCoreEe.defaultProviders,
  standaloneExternalKmsProviders: kmsCoreEe.standaloneProviders
}));
const buildExternalKms = vi.hoisted(() => vi.fn<(deps: { providers?: unknown }) => void>());
vi.mock("./platform/kms-core/ee/external-kms-module", () => ({
  ExternalKmsEeModule: class {
    readonly externalKmsService = {};

    constructor(deps: { providers?: unknown }) {
      buildExternalKms(deps);
    }
  }
}));
const createKmsCore = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("./platform/kms-core/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./platform/kms-core/ce/module")>()),
  KmsCoreModule: { create: createKmsCore }
}));

// Instance Config Core creates its row in the database when it is built, which this test has none of.
vi.mock("./platform/instance-config-core/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./platform/instance-config-core/ce/module")>()),
  InstanceConfigCoreModule: { create: vi.fn(async () => ({})) }
}));

const buildDeps = ({ envConfig = {} }: { envConfig: Record<string, unknown> }) =>
  ({
    db: {},
    keyStore: {},
    mailer: { sendMail: vi.fn(), verify: vi.fn() },
    queueService: { queue: vi.fn(), start: vi.fn() },
    cronJob: { register: vi.fn() },
    envConfig: { isCloud: false, isProductionMode: false, ...envConfig }
  }) as unknown as Parameters<typeof createDomains>[0];

describe("createDomains", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    createKmsCore.mockClear();
    [buildExternalKms, ...Object.values(kmsCoreEe)].forEach((mock) => mock.mockClear());
  });

  test("should give License exactly one usage counter for every metered dimension", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const deps = buildDeps({
      envConfig: {}
    });

    // Action
    const domains = await createDomains(deps);

    // Assert
    expect(domains.license.usageDimensions().sort()).toEqual(
      Meter.all()
        .filter((meter) => meter.source === "count")
        .map((meter) => meter.key)
        .sort()
    );
  });

  test("should register everything License needs, so it starts", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const domains = await createDomains(
      buildDeps({
        envConfig: {}
      })
    );

    // Action
    const start = () => domains.license.start();

    // Assert
    expect(start).not.toThrow();
  });

  test("should register what User Accounts reads from User Federation, so it starts", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const domains = await createDomains(
      buildDeps({
        envConfig: {}
      })
    );

    // Action
    const start = () => domains.userAccounts.start();

    // Assert
    expect(start).not.toThrow();
  });

  test("should refuse a second registration with User Accounts", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const domains = await createDomains(
      buildDeps({
        envConfig: {}
      })
    );

    // Action
    const register = () =>
      domains.userAccounts.register({ googleSsoLogins: domains.userFederation.orgSsoSettingsService });

    // Assert
    expect(register).toThrow("User Accounts' dependents were already registered");
  });

  test("should register what User Federation reads from its EE configs, so it starts", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const domains = await createDomains(
      buildDeps({
        envConfig: {}
      })
    );

    // Action
    const start = () => domains.userFederation.start();

    // Assert
    expect(start).not.toThrow();
  });

  test("should refuse a second registration with User Federation", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const domains = await createDomains(
      buildDeps({
        envConfig: {}
      })
    );

    // Action
    const register = () =>
      domains.userFederation.register({ ssoMethodDirectory: domains.userFederationEe.ssoMethodService });

    // Assert
    expect(register).toThrow("User Federation's dependents were already registered");
  });

  test.each([true, false])(
    "should build one external KMS provider set for both KMS Core modules, private vault addresses allowed: %s",
    async (allowPrivateVaultAddresses) => {
      // Setup
      vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
      const deps = buildDeps({ envConfig: { EXTERNAL_KMS_ALLOW_INTERNAL_IP: allowPrivateVaultAddresses } });

      // Action
      await createDomains(deps);

      // Assert
      expect(kmsCoreEe.defaultProviders.mock.calls).toEqual([[{ allowPrivateVaultAddresses }]]);
      const providers = kmsCoreEe.defaultProviders.mock.results[0].value as unknown;
      expect([kmsCoreEe.create.mock.calls.length, buildExternalKms.mock.calls.length]).toEqual([1, 1]);
      expect(kmsCoreEe.create.mock.calls[0][0].providers).toBe(providers);
      expect(buildExternalKms.mock.calls[0][0].providers).toBe(providers);
    }
  );

  test("should refuse an unlicensed FIPS instance before KMS Core writes a root key", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => {
      throw new Error("FIPS mode is enabled but your license does not include FIPS support.");
    });

    // Action
    const result = createDomains(
      buildDeps({
        envConfig: {}
      })
    );

    // Assert
    await expect(result).rejects.toThrow("FIPS mode is enabled");
    expect(createKmsCore).not.toHaveBeenCalled();
  });
});

describe("startStandaloneKmsCore", () => {
  afterEach(() => {
    createKmsCore.mockClear();
    Object.values(kmsCoreEe).forEach((mock) => mock.mockClear());
  });

  test("should give KMS Core the external KMS providers that need no environment config", async () => {
    // Setup
    const input = { db: {}, envConfig: {} } as unknown as Parameters<typeof startStandaloneKmsCore>[0];

    // Action
    await startStandaloneKmsCore(input);

    // Assert
    const providers = kmsCoreEe.standaloneProviders.mock.results[0].value as unknown;
    expect(kmsCoreEe.create.mock.calls[0][0].providers).toBe(providers);
    expect(kmsCoreEe.defaultProviders).not.toHaveBeenCalled();
  });
});
