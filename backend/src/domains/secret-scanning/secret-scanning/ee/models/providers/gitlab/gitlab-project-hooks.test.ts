import { planGitLabProjectHooks } from "./gitlab-project-hooks";

const hooks = [
  { projectId: 11, projectName: "group/one", hookId: 1 },
  { projectId: 12, projectName: "group/two", hookId: 2 }
];

describe("planGitLabProjectHooks", () => {
  test("should be null when every included project has its hook and none is left over", () => {
    expect(planGitLabProjectHooks(hooks, ["group/two", "group/one"])).toBeNull();
  });

  test("should remove hooks of excluded projects and add the missing ones", () => {
    expect(planGitLabProjectHooks(hooks, ["group/two", "group/three"])).toEqual({
      kept: [hooks[1]],
      stale: [hooks[0]],
      missing: ["group/three"]
    });
  });
});
