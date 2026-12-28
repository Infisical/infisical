import { z } from "zod";

import { registerGroupRouter } from "./group-router";

type TRoute = { method: string; url: string; schema: { querystring?: z.ZodTypeAny } };

describe("group projects search", () => {
  const getQuerySchema = async () => {
    const routes: TRoute[] = [];
    await registerGroupRouter({ route: (route: TRoute) => routes.push(route) } as unknown as FastifyZodProvider);
    const schema = routes.find((route) => route.method === "GET" && route.url === "/:id/projects")?.schema.querystring;
    if (!schema) throw new Error("GET /:id/projects has no querystring schema");
    return schema;
  };

  it.each(["my-project", "My Project", "my_project", "Projet Été"])("accepts %s", async (search) => {
    expect((await getQuerySchema()).safeParse({ search }).success).toBe(true);
  });

  it("still rejects LIKE wildcards", async () => {
    expect((await getQuerySchema()).safeParse({ search: "100%" }).success).toBe(false);
  });
});
