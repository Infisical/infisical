import { IacEngine, IacStack } from "./iac-stack";

const stack = () =>
  IacStack.create({ projectId: "9f1c1a52-0000-4000-8000-000000000001", name: "default", now: new Date() });

describe("IacStack.configure", () => {
  test.each(["--privileged", "-v=/:/host", "alpine --privileged", "alpine;id", "$(id)"])(
    "should refuse the custom image '%s' and keep the settings it had",
    (customImage) => {
      const configured = stack();
      const before = configured.executionSettings;

      const attempt = () => configured.configure({ engine: IacEngine.Custom, customImage, customCommand: "make plan" });

      expect(attempt).toThrow("is not a container image reference");
      expect(configured.executionSettings).toEqual(before);
    }
  );

  test("should take the new engine's default version when switching engine without naming one", () => {
    const configured = stack();
    const openTofuVersion = configured.executionSettings.engineVersion;

    configured.configure({ engine: IacEngine.Terraform });

    expect(configured.executionSettings.engine).toBe(IacEngine.Terraform);
    expect(configured.executionSettings.engineVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(configured.executionSettings.engineVersion).not.toBe(openTofuVersion);
  });

  test.each(["latest", "1.10", "1.10.6; rm -rf /", "../1.0.0"])(
    "should refuse the engine version '%s'",
    (engineVersion) => {
      expect(() => stack().configure({ engineVersion })).toThrow("is not a version number");
    }
  );

  test("should refuse a working directory that climbs out of the repository", () => {
    expect(() => stack().configure({ workingDirectory: "envs/../../etc" })).toThrow("cannot contain '..'");
  });
});
