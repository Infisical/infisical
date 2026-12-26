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

describe("IacStack watched paths", () => {
  const watched = (configured: IacStack) => configured.toJSON().triggerPaths;

  test("should watch its working directory once it is given one", () => {
    const configured = stack();

    configured.configure({ workingDirectory: "envs/prod" });

    expect(watched(configured)).toEqual(["envs/prod"]);
    expect(configured.watches(["envs/prod/main.tf"])).toBe(true);
    expect(configured.watches(["envs/staging/main.tf"])).toBe(false);
  });

  test("should keep running on any change when that is asked for with a working directory", () => {
    const configured = stack();

    configured.configure({ workingDirectory: "envs/prod" });
    configured.setSource({ triggerPaths: [] });

    expect(configured.watchesEverything).toBe(true);
  });

  test("should leave a stack that runs on any change that way when its working directory moves", () => {
    const configured = stack();
    configured.configure({ workingDirectory: "envs/prod" });
    configured.setSource({ triggerPaths: [] });

    configured.configure({ workingDirectory: "envs/production" });

    expect(configured.watchesEverything).toBe(true);
  });

  test.each([["modules"], ["modules/"], ["/modules/**"], ["envs/prod/", "modules"]])(
    "should add the working directory to the watched paths %j",
    (...triggerPaths) => {
      const configured = stack();
      configured.configure({ workingDirectory: "envs/prod" });

      configured.setSource({ triggerPaths });

      expect(watched(configured)).toEqual(["envs/prod", "modules"]);
    }
  );

  test("should stop watching the old working directory when it was stored with a trailing slash", () => {
    const configured = IacStack.restore({
      ...stack().toJSON(),
      workingDirectory: "envs/prod",
      triggerPaths: ["envs/prod/", "modules"]
    });

    configured.configure({ workingDirectory: "envs/production" });

    expect(watched(configured)).toEqual(["envs/production", "modules"]);
  });

  test("should watch the new working directory instead of the old one when it moves", () => {
    const configured = stack();
    configured.configure({ workingDirectory: "envs/prod" });
    configured.setSource({ triggerPaths: ["modules"] });

    configured.configure({ workingDirectory: "envs/production" });

    expect(watched(configured)).toEqual(["envs/production", "modules"]);
  });

  test("should run on any change when the working directory was all it watched and moves to the root", () => {
    const configured = stack();
    configured.configure({ workingDirectory: "envs/prod" });

    configured.configure({ workingDirectory: "" });

    expect(configured.watchesEverything).toBe(true);
  });

  test("should watch only the given paths at the repository root", () => {
    const configured = stack();

    configured.setSource({ triggerPaths: ["modules"] });

    expect(watched(configured)).toEqual(["modules"]);
  });

  test("should keep its settings when the working directory does not fit beside the watched paths", () => {
    const configured = stack();
    configured.setSource({ triggerPaths: Array.from({ length: 50 }, (_, index) => `modules/${index}`) });

    expect(() => configured.configure({ workingDirectory: "envs/prod" })).toThrow("At most 50 trigger paths");
    expect(configured.executionSettings.workingDirectory).toBe("");
  });

  test("should take watched paths saved with a new working directory in place of the ones it had", () => {
    const configured = stack();
    configured.setSource({ triggerPaths: Array.from({ length: 50 }, (_, index) => `modules/${index}`) });

    configured.configure({ workingDirectory: "envs/prod" }, { triggerPaths: ["modules"] });

    expect(watched(configured)).toEqual(["envs/prod", "modules"]);
  });

  test("should run on any change when that is saved with its first working directory", () => {
    const configured = stack();

    configured.configure({ workingDirectory: "envs/prod" }, { triggerPaths: [] });

    expect(configured.watchesEverything).toBe(true);
  });

  test("should watch a working directory written from the current directory by its path from the root", () => {
    const configured = stack();

    configured.configure({ workingDirectory: "./envs/prod" });

    expect(configured.watches(["envs/prod/main.tf"])).toBe(true);
    expect(configured.watches(["envs/staging/main.tf"])).toBe(false);
  });

  test("should keep running on any change when its working directory is the root written as a dot", () => {
    const configured = stack();

    configured.configure({ workingDirectory: "." });

    expect(configured.watchesEverything).toBe(true);
  });
});
