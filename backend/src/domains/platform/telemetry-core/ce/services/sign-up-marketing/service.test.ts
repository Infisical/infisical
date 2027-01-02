import { beforeEach, describe, expect, test, vi } from "vitest";

import { InstanceType } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import type { TTelemetryCoreConfig } from "../../module";
import { buildTelemetryCore } from "../../testing/build-telemetry-core";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const post = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<object>>(async () => ({})));
vi.mock("@app/lib/config/request", () => ({ request: { post } }));

const setup = (config: Partial<TTelemetryCoreConfig> = {}) =>
  buildTelemetryCore({
    config: { loopsApiKey: "loops-key", hubSpot: { portalId: "portal", signupFormId: "form" }, ...config }
  }).module.signUpMarketingService;

const signUp = { email: "ana@acme.com", firstName: "Ana", lastName: "" };

beforeEach(() => {
  post.mockClear();
});

describe("SignUpMarketingService.recordLoopsSignUp", () => {
  test("should send the sign-up in production only", async () => {
    // Setup
    const development = setup({ isProductionMode: false });
    const production = setup();

    // Action
    await development.recordLoopsSignUp(signUp);
    await production.recordLoopsSignUp(signUp);

    // Assert
    expect(post.mock.calls).toEqual([
      [
        "https://app.loops.so/api/v1/events/send",
        { eventName: "Sign Up", ...signUp },
        { headers: { Accept: "application/json", Authorization: "Bearer loops-key" } }
      ]
    ]);
  });

  test("should not fail the sign-up when Loops refuses it", async () => {
    // Setup
    post.mockRejectedValueOnce(new Error("down"));

    // Action
    const result = setup().recordLoopsSignUp(signUp);

    // Assert
    await expect(result).resolves.toBeUndefined();
  });
});

describe("SignUpMarketingService.recordHubSpotSignUp", () => {
  test("should submit the form with only the names given and the tracking cookie", async () => {
    // Setup
    const service = setup({ siteUrl: "https://app.test" });

    // Action
    await service.recordHubSpotSignUp({ ...signUp, signupMethod: "invite", hubspotUtk: "utk" });

    // Assert
    expect(post.mock.calls[0].slice(0, 2)).toEqual([
      "https://api.hsforms.com/submissions/v3/integration/submit/portal/form",
      {
        fields: [
          { name: "email", value: "ana@acme.com" },
          { name: "signup_method", value: "invite" },
          { name: "firstname", value: "Ana" }
        ],
        context: { pageUri: "https://app.test/signup", pageName: "App Signup", hutk: "utk" }
      }
    ]);
  });

  test("should send nothing outside Infisical Cloud", async () => {
    // Setup
    const licenseService = new FakeLicenseService();
    licenseService.instance = { ...licenseService.instance, instanceType: InstanceType.OnPrem };
    const { module } = buildTelemetryCore({
      licenseService,
      config: { hubSpot: { portalId: "portal", signupFormId: "form" } }
    });

    // Action
    await module.signUpMarketingService.recordHubSpotSignUp({ ...signUp, signupMethod: "invite" });

    // Assert
    expect(post).not.toHaveBeenCalled();
  });
});
