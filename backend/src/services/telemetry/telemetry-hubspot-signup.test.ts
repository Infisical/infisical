import { AxiosError } from "axios";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { MarketingConsent } from "./signup-attribution";
import { SignupAttributionType } from "./telemetry-types";

const mockConfig = vi.hoisted(() => ({
  isProductionMode: true,
  TELEMETRY_ENABLED: true,
  SITE_URL: "https://app.infisical.com",
  HUBSPOT_PORTAL_ID: "portal",
  HUBSPOT_SIGNUP_FORM_ID: "signup-form",
  HUBSPOT_SIGNUP_SURVEY_FORM_ID: "survey-form"
}));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => mockConfig
}));

const requestMock = vi.hoisted(() => ({
  post: vi.fn<(url: string, body: unknown) => Promise<object>>(async () => ({}))
}));

vi.mock("@app/lib/config/request", () => ({ request: requestMock }));

const loggerMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock("@app/lib/logger", () => ({ logger: loggerMock }));

// eslint-disable-next-line import/first
import { telemetryServiceFactory } from "./telemetry-service";

const createService = () =>
  telemetryServiceFactory({
    keyStore: {} as never,
    licenseService: new FakeLicenseService(),
    instanceConfigService: new FakeInstanceConfigService(),
    orgDAL: {} as never,
    emailDomainDAL: {} as never
  });

const signup = {
  email: "a@b.com",
  signupMethod: AuthMethod.EMAIL,
  firstTouch: { utmSource: "google", gclid: "click" },
  signupPageUri: "https://app.infisical.com/signup?utm_source=google",
  hubspotUtk: "hutk-1",
  ipAddress: "203.0.113.7",
  marketingConsent: MarketingConsent.Unknown
};

const survey = {
  userId: "user-1",
  email: "a@b.com",
  userCreatedAt: new Date(),
  attributionSource: "A friend",
  attributionType: SignupAttributionType.UserProvided,
  ipAddress: "203.0.113.7",
  marketingConsent: MarketingConsent.Unknown,
  hasFirstTouch: true
};

type TSubmission = { fields: { name: string; value: string }[]; context: Record<string, string> };
const lastSubmission = () => requestMock.post.mock.calls.at(-1)?.[1] as TSubmission;

describe("HubSpot signup attribution", () => {
  beforeEach(() => {
    requestMock.post.mockClear();
    mockConfig.TELEMETRY_ENABLED = true;
  });

  test("sends first touch, signup page, IP address and the survey when telemetry is on", async () => {
    const service = createService();
    await service.sendHubSpotSignupEvent(signup);

    const { fields, context } = lastSubmission();
    expect(fields).toEqual(expect.arrayContaining([{ name: "gclid", value: "click" }]));
    expect(context.pageUri).toBe("https://app.infisical.com/signup?utm_source=google");
    expect(context.ipAddress).toBe("203.0.113.7");

    await service.sendHubSpotSignupAttribution(survey);
    expect(requestMock.post).toHaveBeenCalledTimes(2);
  });

  test("sends only the basic signup submission when telemetry is off", async () => {
    mockConfig.TELEMETRY_ENABLED = false;
    const service = createService();
    await service.sendHubSpotSignupEvent(signup);

    expect(lastSubmission()).toEqual({
      fields: [
        { name: "email", value: "a@b.com" },
        { name: "signup_method", value: "email" }
      ],
      context: { pageUri: "https://app.infisical.com/signup", pageName: "App Signup", hutk: "hutk-1" }
    });

    await service.sendHubSpotSignupAttribution(survey);
    expect(requestMock.post).toHaveBeenCalledTimes(1);
    expect(service.isHubSpotSignupAttributionEnabled()).toBe(false);
  });

  test("sends only the basic signup submission when the visitor rejected marketing cookies", async () => {
    const service = createService();
    await service.sendHubSpotSignupEvent({ ...signup, marketingConsent: MarketingConsent.Denied });

    expect(lastSubmission()).toEqual({
      fields: [
        { name: "email", value: "a@b.com" },
        { name: "signup_method", value: "email" }
      ],
      context: { pageUri: "https://app.infisical.com/signup", pageName: "App Signup" }
    });

    await service.sendHubSpotSignupAttribution({ ...survey, marketingConsent: MarketingConsent.Denied });
    expect(lastSubmission().context.ipAddress).toBeUndefined();
  });

  test("leaves out the IP address without a consent answer or a first touch", async () => {
    const service = createService();
    await service.sendHubSpotSignupEvent({ ...signup, firstTouch: undefined });
    expect(lastSubmission().context.ipAddress).toBeUndefined();
    expect(lastSubmission().context.pageUri).toBe("https://app.infisical.com/signup?utm_source=google");

    await service.sendHubSpotSignupEvent({
      ...signup,
      firstTouch: undefined,
      marketingConsent: MarketingConsent.Granted
    });
    expect(lastSubmission().context.ipAddress).toBe("203.0.113.7");

    await service.sendHubSpotSignupAttribution({ ...survey, hasFirstTouch: false });
    expect(lastSubmission().context.ipAddress).toBeUndefined();
  });

  test("logs only the status of a HubSpot rejection, never the response body", async () => {
    requestMock.post.mockRejectedValueOnce(
      new AxiosError("Bad Request", "ERR_BAD_REQUEST", undefined, undefined, {
        status: 400,
        data: { echoed: "A friend" }
      } as never)
    );

    await createService().sendHubSpotSignupAttribution(survey);

    expect(loggerMock.error).toHaveBeenCalledWith(
      { status: 400, code: "ERR_BAD_REQUEST" },
      "Failed to send HubSpot signup attribution [userId=user-1]"
    );
  });
});
