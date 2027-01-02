import { z } from "zod";

import { registerDynamicSecretRouter } from "./dynamic-secret-router";

type TRouteOptions = { method: string; schema: { body: z.ZodTypeAny } };

const getUpdateBodySchema = async () => {
  const routes: TRouteOptions[] = [];
  await registerDynamicSecretRouter({
    route: (options: TRouteOptions) => routes.push(options)
  } as unknown as FastifyZodProvider);
  return routes.find(({ method }) => method === "PATCH")!.schema.body;
};

const updateBody = (data: Record<string, unknown>) => ({
  projectSlug: "my-project",
  environmentSlug: "dev",
  data
});

describe("update dynamic secret body", () => {
  test("refuses an empty default TTL", async () => {
    const schema = await getUpdateBodySchema();
    const result = schema.safeParse(updateBody({ defaultTTL: "" }));

    expect(result.success ? [] : result.error.issues.map((issue) => issue.path)).toEqual([["data", "defaultTTL"]]);
  });

  test("accepts an omitted default TTL, and an empty max TTL, which means no max", async () => {
    const schema = await getUpdateBodySchema();

    expect(schema.safeParse(updateBody({ maxTTL: "" })).success).toBe(true);
  });
});
