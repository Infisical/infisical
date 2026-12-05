import { z } from "zod";

import { registerAlertingRouter } from "./alerting-router";

type TRoute = { method: string; url: string; schema: { body?: z.ZodTypeAny } };

const getBodySchema = async (method: string, url: string) => {
  const routes: TRoute[] = [];
  await registerAlertingRouter(
    { route: (route: TRoute) => routes.push(route) } as unknown as FastifyZodProvider,
    {} as never
  );
  const schema = routes.find((route) => route.method === method && route.url === url)?.schema.body;
  if (!schema) throw new Error(`${method} ${url} has no body schema`);
  return schema;
};

const PADDED = "\n  on-call: #pki-help  \n";
const AT_LIMIT = "x".repeat(1000);
const OVER_LIMIT = "x".repeat(1001);

describe("alert description", () => {
  test.each([
    {
      route: "POST /api/v1/alerts",
      method: "POST",
      url: "/",
      body: {
        name: "expiry",
        resourceType: "cert-manager.application",
        eventType: "expiration",
        channels: [{ name: "ops", channelType: "webhook" }]
      }
    },
    { route: "PATCH /api/v1/alerts/:alertId", method: "PATCH", url: "/:alertId", body: {} },
    {
      route: "POST /api/v1/alerts/channels/test",
      method: "POST",
      url: "/channels/test",
      body: { resourceType: "cert-manager.application", channelType: "webhook" }
    }
  ])("$route keeps the description as sent and allows up to 1,000 characters", async ({ method, url, body }) => {
    const schema = await getBodySchema(method, url);
    const parse = (description: string) => schema.safeParse({ ...body, description });

    expect(parse(PADDED)).toMatchObject({ success: true, data: { description: PADDED } });
    expect(parse(AT_LIMIT).success).toBe(true);
    expect(parse(OVER_LIMIT).success).toBe(false);
  });
});
