import {
  registerDeprecatedProjectRoleV2Router,
  registerProjectRoleRouter,
  TProjectRoleRouterDeps
} from "./project-role-router";

type TRoute = { method: string; url: string; schema: { operationId: string } };

const routesOf = async (register: typeof registerProjectRoleRouter) => {
  const routes: TRoute[] = [];
  const server = { route: (route: TRoute) => routes.push(route) };
  await register(server as never, {} as TProjectRoleRouterDeps);
  return routes.map(({ method, url, schema }) => `${method} ${url} ${schema.operationId}`);
};

// Operation ids are what generated API clients call, so neither set may change.
describe("project role routers", () => {
  test("should register the v1 routes with V1 operation ids, including the lookup by role id", async () => {
    expect(await routesOf(registerProjectRoleRouter)).toEqual([
      "POST /:projectId/roles createProjectRoleV1",
      "PATCH /:projectId/roles/:roleId updateProjectRoleV1",
      "DELETE /:projectId/roles/:roleId deleteProjectRoleV1",
      "GET /:projectId/roles listProjectRolesV1",
      "GET /:projectId/roles/slug/:roleSlug getProjectRoleBySlugV1",
      "GET /roles/:roleId getProjectRoleByIdV1"
    ]);
  });

  test("should register the deprecated v2 routes with unsuffixed operation ids and no lookup by role id", async () => {
    expect(await routesOf(registerDeprecatedProjectRoleV2Router)).toEqual([
      "POST /:projectId/roles createProjectRole",
      "PATCH /:projectId/roles/:roleId updateProjectRole",
      "DELETE /:projectId/roles/:roleId deleteProjectRole",
      "GET /:projectId/roles listProjectRoles",
      "GET /:projectId/roles/slug/:roleSlug getProjectRoleBySlug"
    ]);
  });
});
