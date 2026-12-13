import { IacEngine, IacWorkspace } from "./iac-workspace";

const workspace = () =>
  IacWorkspace.create({
    projectId: "9f1c1a52-0000-4000-8000-000000000001",
    orgId: "9f1c1a52-0000-4000-8000-000000000002"
  });

describe("IacWorkspace.configure", () => {
  test("should accept a custom image reference with a registry, tag or digest", () => {
    const configured = workspace();

    configured.configure({
      engine: IacEngine.Custom,
      customImage: "  registry.example.com:5000/team/runner@sha256:abc123  ",
      customCommand: "make plan"
    });

    expect(configured.executionSettings).toMatchObject({
      engine: IacEngine.Custom,
      customImage: "registry.example.com:5000/team/runner@sha256:abc123",
      customCommand: "make plan"
    });
  });

  test.each(["--privileged", "-v=/:/host", "alpine --privileged", "alpine;id", "$(id)"])(
    "should refuse the custom image '%s' and keep the settings it had",
    (customImage) => {
      const configured = workspace();
      const before = configured.executionSettings;

      const attempt = () => configured.configure({ engine: IacEngine.Custom, customImage, customCommand: "make plan" });

      expect(attempt).toThrow("is not a container image reference");
      expect(configured.executionSettings).toEqual(before);
    }
  );

  test("should take the new engine's default version when switching engine without naming one", () => {
    const configured = workspace();
    const openTofuVersion = configured.executionSettings.engineVersion;

    configured.configure({ engine: IacEngine.Terraform });

    expect(configured.executionSettings.engine).toBe(IacEngine.Terraform);
    expect(configured.executionSettings.engineVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(configured.executionSettings.engineVersion).not.toBe(openTofuVersion);
  });

  test.each(["latest", "1.10", "1.10.6; rm -rf /", "../1.0.0"])(
    "should refuse the engine version '%s'",
    (engineVersion) => {
      expect(() => workspace().configure({ engineVersion })).toThrow("is not a version number");
    }
  );

  test("should refuse a working directory that climbs out of the repository", () => {
    expect(() => workspace().configure({ workingDirectory: "envs/../../etc" })).toThrow("cannot contain '..'");
  });
});
