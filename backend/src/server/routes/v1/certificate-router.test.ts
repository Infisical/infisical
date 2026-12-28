import { z } from "zod";

import { registerCertificateRouter } from "./certificate-router";

type TRoute = { method: string; url: string; schema: { body?: z.ZodTypeAny } };

const getBodySchema = async (method: string, url: string) => {
  const routes: TRoute[] = [];
  await registerCertificateRouter({ route: (route: TRoute) => routes.push(route) } as unknown as FastifyZodProvider);
  const schema = routes.find((route) => route.method === method && route.url === url)?.schema.body;
  if (!schema) throw new Error(`${method} ${url} has no body schema`);
  return schema;
};

describe("certificate renewal customExtensions schema", () => {
  const oid = "1.3.6.1.4.1.99001.1";

  it("requires a value for each custom extension on POST /:id/renew", async () => {
    const schema = await getBodySchema("POST", "/:id/renew");

    expect(schema.safeParse({ attributes: { customExtensions: [{ oid, critical: true }] } }).success).toBe(false);
    expect(
      schema.safeParse({ attributes: { customExtensions: [{ oid, value: "ops-prod", critical: true }] } }).success
    ).toBe(true);
    expect(schema.safeParse({ attributes: { customExtensions: [] } }).success).toBe(true);
  });

  it("still allows omitting value on POST / so profile defaults can supply it at issuance", async () => {
    const schema = await getBodySchema("POST", "/");

    expect(
      schema.safeParse({
        profileId: "00000000-0000-4000-8000-000000000001",
        attributes: { customExtensions: [{ oid, critical: true }] }
      }).success
    ).toBe(true);
  });
});
