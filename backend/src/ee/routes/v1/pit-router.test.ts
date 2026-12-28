import { writeLimit } from "@app/server/config/rateLimiter";

import { registerPITRouter } from "./pit-router";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ MAX_SECRETS_PER_BATCH_REQUEST: 1000 })
}));

type TRoute = { method: string; url: string; config: { rateLimit: unknown } };

describe("point-in-time recovery rate limits", () => {
  it.each(["/commits/:commitId/rollback", "/commits/:commitId/revert"])("uses the write limit on %s", async (url) => {
    const routes: TRoute[] = [];
    await registerPITRouter({ route: (route: TRoute) => routes.push(route) } as unknown as FastifyZodProvider);

    expect(routes.find((route) => route.method === "POST" && route.url === url)?.config.rateLimit).toBe(writeLimit);
  });
});
