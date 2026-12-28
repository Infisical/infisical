import { RuleViolationError } from "@app/domains/lib/errors";

import { ResourceAuthMethodType } from "../models/auth-method";
import { ResourceType, TResourceRef } from "../models/resource-ref";
import { TKubernetesProxyResolver, TResourceLoginService } from "../services/dependencies";
import { FakeResourceAuthState } from "./fake-resource-auth-state";

type TAwsLogin = { configId: string; principalArn: string; accountId: string };
type TGcpLogin = { configId: string; serviceAccountEmail: string; projectId?: string; zone?: string };
type TKubernetesLogin = { configId: string; namespace: string; serviceAccountName: string };

type TLoginMethod = ResourceAuthMethodType.Aws | ResourceAuthMethodType.Gcp | ResourceAuthMethodType.Kubernetes;

type TOutcome = { result: unknown } | { error: Error };

// A cloud or cluster login answers what was seeded for its resource and method; an unseeded one is refused.
// Enrollment tokens are checked against the ones FakeResourceTokenService minted on the same state.
export class FakeResourceLoginService implements TResourceLoginService {
  private readonly outcomes = new Map<string, TOutcome>();

  constructor(readonly state: FakeResourceAuthState = new FakeResourceAuthState()) {}

  succeedAws(resource: TResourceRef, result: TAwsLogin): this {
    return this.$seed(resource, ResourceAuthMethodType.Aws, { result });
  }

  succeedGcp(resource: TResourceRef, result: TGcpLogin): this {
    return this.$seed(resource, ResourceAuthMethodType.Gcp, { result });
  }

  succeedKubernetes(resource: TResourceRef, result: TKubernetesLogin): this {
    return this.$seed(resource, ResourceAuthMethodType.Kubernetes, { result });
  }

  refuse(resource: TResourceRef, method: TLoginMethod, error: Error): this {
    return this.$seed(resource, method, { error });
  }

  async verifyAws(input: {
    resource: TResourceRef;
    orgId: string;
    resourceName: string;
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
  }): Promise<TAwsLogin> {
    return this.$answer(input.resource, ResourceAuthMethodType.Aws) as TAwsLogin;
  }

  async verifyGcp(input: {
    resource: TResourceRef;
    orgId: string;
    resourceName: string;
    jwt: string;
  }): Promise<TGcpLogin> {
    return this.$answer(input.resource, ResourceAuthMethodType.Gcp) as TGcpLogin;
  }

  async verifyKubernetes(input: {
    resource: TResourceRef;
    orgId: string;
    resourceName: string;
    jwt: string;
    proxyResolver?: TKubernetesProxyResolver;
  }): Promise<TKubernetesLogin> {
    return this.$answer(input.resource, ResourceAuthMethodType.Kubernetes) as TKubernetesLogin;
  }

  async verifyEnrollmentToken({
    token,
    expectedResourceType
  }: {
    token: string;
    expectedResourceType: ResourceType;
  }): Promise<{ resource: TResourceRef; enrollmentTokenId: string }> {
    const enrollmentToken = this.state.findEnrollmentTokenByValue(token);
    if (!enrollmentToken) throw new RuleViolationError({ message: "Invalid enrollment token" });
    if (enrollmentToken.expiresAt.getTime() <= Date.now()) {
      this.state.deleteEnrollmentToken(enrollmentToken.id);
      throw new RuleViolationError({ message: "Enrollment token has expired" });
    }
    const { resource } = enrollmentToken;
    if (resource.type !== expectedResourceType) {
      throw new RuleViolationError({
        message: `Enrollment token belongs to a ${resource.type}, not a ${expectedResourceType}`
      });
    }
    return { resource, enrollmentTokenId: enrollmentToken.id };
  }

  private $seed(resource: TResourceRef, method: TLoginMethod, outcome: TOutcome): this {
    this.outcomes.set(`${resource.type}:${resource.id}:${method}`, outcome);
    return this;
  }

  private $answer(resource: TResourceRef, method: TLoginMethod): unknown {
    const outcome = this.outcomes.get(`${resource.type}:${resource.id}:${method}`);
    if (!outcome) throw new RuleViolationError({ message: `No ${method} login was seeded for this resource` });
    if ("error" in outcome) throw outcome.error;
    return outcome.result;
  }
}
