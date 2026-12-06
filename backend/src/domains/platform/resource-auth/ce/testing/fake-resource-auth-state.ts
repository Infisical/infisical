import { ResourceAuthMethodType } from "../models/auth-method";
import { TResourceRef } from "../models/resource-ref";
import { TAuthMethodView } from "../services/dependencies";

export type TFakeBinding = {
  id: string;
  resource: TResourceRef;
  view: TAuthMethodView;
  kubernetesProxy: { gatewayV2Id: string | null; gatewayPoolId: string | null } | null;
};

export type TFakeEnrollmentToken = {
  id: string;
  token: string;
  bindingId: string;
  resource: TResourceRef;
  expiresAt: Date;
};

const resourceKey = (resource: TResourceRef) => `${resource.type}:${resource.id}`;

// What the three Resource Auth fakes share: pass one instance to each so a token minted by the token fake is the one
// the login fake verifies and the method fake consumes.
export class FakeResourceAuthState {
  private readonly bindings = new Map<string, TFakeBinding>();

  private readonly enrollmentTokens = new Map<string, TFakeEnrollmentToken>();

  private sequence = 0;

  nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}-${this.sequence}`;
  }

  findBinding(resource: TResourceRef): TFakeBinding | null {
    return this.bindings.get(resourceKey(resource)) ?? null;
  }

  saveBinding(binding: TFakeBinding): void {
    this.bindings.set(resourceKey(binding.resource), binding);
  }

  listBindings(): TFakeBinding[] {
    return [...this.bindings.values()];
  }

  findEnrollmentTokenByValue(token: string): TFakeEnrollmentToken | null {
    return [...this.enrollmentTokens.values()].find((entry) => entry.token === token) ?? null;
  }

  pendingEnrollmentTokens(bindingId: string): TFakeEnrollmentToken[] {
    return [...this.enrollmentTokens.values()].filter((entry) => entry.bindingId === bindingId);
  }

  addEnrollmentToken(token: TFakeEnrollmentToken): void {
    this.enrollmentTokens.set(token.id, token);
  }

  deleteEnrollmentToken(id: string): boolean {
    return this.enrollmentTokens.delete(id);
  }

  deleteEnrollmentTokensFor(bindingId: string): void {
    this.pendingEnrollmentTokens(bindingId).forEach((entry) => this.enrollmentTokens.delete(entry.id));
  }

  isTokenBound(resource: TResourceRef): boolean {
    return this.findBinding(resource)?.view.method === ResourceAuthMethodType.Token;
  }
}
