import { crypto } from "@app/lib/crypto/cryptography";

import { createDomains } from "./domains";
import { Meter } from "./platform/license/ce/module";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

// KMS Core reads the root key from the database on build, and this test has no database.
vi.mock("./platform/kms-core/ee/module", () => ({
  KmsCoreEeModule: { create: vi.fn(async () => ({ hooks: {} })) }
}));
vi.mock("./platform/kms-core/ee/external-kms-module", () => ({
  ExternalKmsEeModule: class {
    readonly externalKmsService = {};
  }
}));
const createKmsCore = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("./platform/kms-core/ce/module", () => ({
  KmsCoreModule: { create: createKmsCore }
}));

// Instance Config Core creates its row in the database when it is built, which this test has none of.
vi.mock("./platform/instance-config-core/ce/module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./platform/instance-config-core/ce/module")>()),
  InstanceConfigCoreModule: { create: vi.fn(async () => ({})) }
}));

const buildDeps = () =>
  ({
    db: {},
    keyStore: {},
    mailer: { sendMail: vi.fn(), verify: vi.fn() },
    queueService: { queue: vi.fn(), start: vi.fn() },
    cronJob: { register: vi.fn() },
    envConfig: { isCloud: false, isProductionMode: false }
  }) as unknown as Parameters<typeof createDomains>[0];

describe("createDomains", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    createKmsCore.mockClear();
  });

  test("should give License exactly one usage counter for every metered dimension", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const deps = buildDeps();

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
    const domains = await createDomains(buildDeps());

    // Action
    const start = () => domains.license.start();

    // Assert
    expect(start).not.toThrow();
  });

  test("should register what User Accounts reads from User Federation, so it starts", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const domains = await createDomains(buildDeps());

    // Action
    const start = () => domains.userAccounts.start();

    // Assert
    expect(start).not.toThrow();
  });

  test("should refuse a second registration with User Accounts", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const domains = await createDomains(buildDeps());

    // Action
    const register = () =>
      domains.userAccounts.register({ googleSsoLogins: domains.userFederation.orgSsoSettingsService });

    // Assert
    expect(register).toThrow("User Accounts' dependents were already registered");
  });

  test("should register what User Federation reads from its EE configs, so it starts", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const domains = await createDomains(buildDeps());

    // Action
    const start = () => domains.userFederation.start();

    // Assert
    expect(start).not.toThrow();
  });

  test("should refuse a second registration with User Federation", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const domains = await createDomains(buildDeps());

    // Action
    const register = () =>
      domains.userFederation.register({ ssoMethodDirectory: domains.userFederationEe.ssoMethodService });

    // Assert
    expect(register).toThrow("User Federation's dependents were already registered");
  });

  test("should register what Organizations reads from User Federation, so it starts", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => undefined);
    const domains = await createDomains(buildDeps());

    // Action
    const start = () => domains.organizations.start();

    // Assert
    expect(start).not.toThrow();
  });

  test("should refuse an unlicensed FIPS instance before KMS Core writes a root key", async () => {
    // Setup
    vi.spyOn(crypto, "verifyFipsLicense").mockImplementation(() => {
      throw new Error("FIPS mode is enabled but your license does not include FIPS support.");
    });

    // Action
    const result = createDomains(buildDeps());

    // Assert
    await expect(result).rejects.toThrow("FIPS mode is enabled");
    expect(createKmsCore).not.toHaveBeenCalled();
  });
});
