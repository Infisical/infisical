import { RuleViolationError } from "@app/domains/lib/errors";

import { RESOURCE_LABEL, TResourceRef } from "../models/resource-ref";
import { TResourceTokenService } from "../services/dependencies";
import { FakeResourceAuthState } from "./fake-resource-auth-state";

const ENROLLMENT_TOKEN_TTL_SECONDS = 3600;

// Access tokens are `access:<type>:<id>:<tokenVersion>`, and every one issued is recorded.
export class FakeResourceTokenService implements TResourceTokenService {
  readonly issued: { resource: TResourceRef; orgId: string; tokenVersion: number; accessToken: string }[] = [];

  constructor(readonly state: FakeResourceAuthState = new FakeResourceAuthState()) {}

  async mintEnrollmentToken({
    resource
  }: {
    resource: TResourceRef;
    orgId: string;
  }): Promise<{ id: string; token: string; expiresAt: Date; ttl: number; createdAt: Date }> {
    const binding = this.state.findBinding(resource);
    if (!binding || !this.state.isTokenBound(resource)) {
      throw new RuleViolationError({
        message: `${RESOURCE_LABEL[resource.type]} is not configured for token authentication (current method: ${binding?.view.method ?? "none"})`
      });
    }
    this.state.deleteEnrollmentTokensFor(binding.id);
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + ENROLLMENT_TOKEN_TTL_SECONDS * 1000);
    const id = this.state.nextId("enrollment-token");
    const token = `enroll:${id}`;
    this.state.addEnrollmentToken({ id, token, bindingId: binding.id, resource, expiresAt });
    return { id, token, expiresAt, ttl: ENROLLMENT_TOKEN_TTL_SECONDS, createdAt };
  }

  issueAccessToken(input: { resource: TResourceRef; orgId: string; tokenVersion: number }): string {
    const accessToken = `access:${input.resource.type}:${input.resource.id}:${input.tokenVersion}`;
    this.issued.push({ ...input, accessToken });
    return accessToken;
  }
}
