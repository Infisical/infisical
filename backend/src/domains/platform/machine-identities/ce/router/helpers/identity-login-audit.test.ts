import type { FastifyRequest } from "fastify";
import { describe, expect, test, vi } from "vitest";

import { AuthenticationRefusedError } from "@app/domains/lib/errors";

import { identityLoginAudit } from "./identity-login-audit";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const loginRequest = () => ({ headers: {}, realIp: "192.0.2.1" }) as FastifyRequest;
const identity = { identityId: "identity-1", name: "ci", orgId: "org-1" };

const loginAuditWith = (record = vi.fn()) =>
  identityLoginAudit({
    auditLogRecorderService: { record } as never,
    actorContextService: { system: vi.fn() } as never
  });

describe("the identity a login leaves for the request log line", () => {
  test("is set on success, even when the audit fails", async () => {
    const req = loginRequest();
    await loginAuditWith(vi.fn().mockRejectedValue(new Error("audit down"))).succeeded(req, identity, {} as never);
    expect(req.loginIdentity).toEqual({ identityId: "identity-1", orgId: "org-1" });
  });

  test("is set on a refusal that names the identity", async () => {
    const req = loginRequest();
    const refusal = new AuthenticationRefusedError({
      message: "refused",
      details: { identityId: "identity-1", identityName: "ci", orgId: "org-1", reasonCode: "x" }
    });
    await loginAuditWith().refused(req, refusal, () => ({}) as never);
    expect(req.loginIdentity).toEqual({ identityId: "identity-1", orgId: "org-1" });
  });

  test("is left unset when nobody was identified", async () => {
    const req = loginRequest();
    await loginAuditWith().refused(req, new AuthenticationRefusedError({ message: "refused" }), () => ({}) as never);
    expect(req.loginIdentity).toBeUndefined();
  });
});
