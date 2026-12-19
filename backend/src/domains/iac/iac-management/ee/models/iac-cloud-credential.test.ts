import { RuleViolationError } from "@app/domains/lib/errors";

import { IacCloudCredential } from "./iac-cloud-credential";
import { IacRunJobType } from "./iac-run-job";

const settings = {
  projectId: "project",
  stackId: null as string | null,
  appConnectionId: "apply-connection",
  planAppConnectionId: null as string | null,
  region: "us-east-1",
  sessionDurationSeconds: 3600
};

describe("IacCloudCredential", () => {
  test("should plan with the apply connection when no plan connection is set", () => {
    const credential = IacCloudCredential.create(settings);

    expect(credential.connectionIdFor(IacRunJobType.Plan)).toBe("apply-connection");
    expect(credential.connectionIdFor(IacRunJobType.Apply)).toBe("apply-connection");
  });

  test("should plan with the plan connection and apply with the apply connection", () => {
    const credential = IacCloudCredential.create({ ...settings, planAppConnectionId: "plan-connection" });

    expect(credential.connectionIdFor(IacRunJobType.Plan)).toBe("plan-connection");
    expect(credential.connectionIdFor(IacRunJobType.Apply)).toBe("apply-connection");
  });

  test("should store no plan connection when it is the apply connection", () => {
    const credential = IacCloudCredential.create({ ...settings, planAppConnectionId: "apply-connection" });

    expect(credential.toJSON().planAppConnectionId).toBeNull();
  });

  test.each(["", "us_east_1", "US-EAST-1", "us-east-1; rm -rf /", "us-east"])(
    "should refuse the region '%s'",
    (region) => {
      expect(() => IacCloudCredential.create({ ...settings, region })).toThrow(RuleViolationError);
    }
  );

  test.each([899, 43_201, 1800.5])("should refuse a session of %s seconds", (sessionDurationSeconds) => {
    expect(() => IacCloudCredential.create({ ...settings, sessionDurationSeconds })).toThrow(RuleViolationError);
  });

  test("should refuse an update to an invalid region and keep the current one", () => {
    const credential = IacCloudCredential.create(settings);

    expect(() => credential.update({ ...settings, region: "nowhere" })).toThrow(RuleViolationError);
    expect(credential.region).toBe("us-east-1");
  });

  test("should prefer the stack's credential over the project's", () => {
    const project = IacCloudCredential.create(settings);
    const stack = IacCloudCredential.create({ ...settings, stackId: "stack", region: "eu-west-1" });

    expect(IacCloudCredential.effectiveFor([project, stack])).toBe(stack);
    expect(IacCloudCredential.effectiveFor([project])).toBe(project);
    expect(IacCloudCredential.effectiveFor([])).toBeNull();
  });
});
