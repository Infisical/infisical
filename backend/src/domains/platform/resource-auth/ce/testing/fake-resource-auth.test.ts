import { RuleViolationError } from "@app/domains/lib/errors";

import { KubernetesTokenReviewMode, ResourceAuthMethodType } from "../models/auth-method";
import { ResourceType, TResourceRef } from "../models/resource-ref";
import { FakeResourceAuthMethodService } from "./fake-resource-auth-method-service";
import { FakeResourceAuthState } from "./fake-resource-auth-state";
import { FakeResourceLoginService } from "./fake-resource-login-service";
import { FakeResourceTokenService } from "./fake-resource-token-service";

const gateway: TResourceRef = { type: ResourceType.Gateway, id: "gateway-1" };

const build = () => {
  const state = new FakeResourceAuthState();
  return {
    methods: new FakeResourceAuthMethodService(state),
    login: new FakeResourceLoginService(state),
    tokens: new FakeResourceTokenService(state)
  };
};

describe("Resource Auth fakes", () => {
  test("a minted enrollment token verifies once and is single-use", async () => {
    const { methods, login, tokens } = build();
    await methods.seed({ resource: gateway, authMethod: { method: ResourceAuthMethodType.Token } });

    const { token } = await tokens.mintEnrollmentToken({ resource: gateway, orgId: "org-1" });
    const { resource, enrollmentTokenId } = await login.verifyEnrollmentToken({
      token,
      expectedResourceType: ResourceType.Gateway
    });
    expect(resource).toEqual(gateway);
    expect(await methods.canRevoke({ resource: gateway, tokenVersion: 0, legacyIdentityId: null })).toBe(true);

    await methods.within().consumeEnrollmentToken(enrollmentTokenId);
    await expect(methods.within().consumeEnrollmentToken(enrollmentTokenId)).rejects.toThrow(
      new RuleViolationError({ message: "Enrollment token has already been used" })
    );
    await expect(login.verifyEnrollmentToken({ token, expectedResourceType: ResourceType.Gateway })).rejects.toThrow(
      "Invalid enrollment token"
    );
  });

  test("refuses a token for another resource type and minting without token auth", async () => {
    const { methods, login, tokens } = build();
    await expect(tokens.mintEnrollmentToken({ resource: gateway, orgId: "org-1" })).rejects.toThrow(
      "Gateway is not configured for token authentication (current method: none)"
    );

    await methods.seed({ resource: gateway, authMethod: { method: ResourceAuthMethodType.Token } });
    const { token } = await tokens.mintEnrollmentToken({ resource: gateway, orgId: "org-1" });
    await expect(login.verifyEnrollmentToken({ token, expectedResourceType: ResourceType.Relay })).rejects.toThrow(
      "Enrollment token belongs to a gateway, not a relay"
    );

    await methods.within().dropPendingTokens(gateway);
    expect(await methods.canRevoke({ resource: gateway, tokenVersion: 0, legacyIdentityId: null })).toBe(false);
  });

  test("setMethod stores the view and Kubernetes proxy", async () => {
    const { methods } = build();
    const view = await methods.setMethod({
      resource: gateway,
      orgId: "org-1",
      legacyIdentityId: null,
      authMethod: {
        method: ResourceAuthMethodType.Kubernetes,
        allowedNamespaces: "default",
        allowedNames: "",
        allowedAudience: "",
        verifyTlsCertificate: true,
        tokenReviewerJwt: "jwt",
        gatewayV2Id: "reviewer-gateway"
      }
    });

    expect(await methods.getView({ resource: gateway, orgId: "org-1", legacyIdentityId: null })).toEqual(view);
    expect(view.method === ResourceAuthMethodType.Kubernetes && view.config.hasTokenReviewerJwt).toBe(true);
    expect(await methods.listKubernetesReviewers({ gatewayId: "reviewer-gateway" })).toEqual([gateway]);
    expect(await methods.findKubernetesProxyOf(gateway)).toEqual({
      gatewayV2Id: "reviewer-gateway",
      gatewayPoolId: null,
      tokenReviewMode: KubernetesTokenReviewMode.Api
    });
  });

  test("setMethod returns an AWS view with only the config fields", async () => {
    const { methods } = build();
    const view = await methods.setMethod({
      resource: gateway,
      orgId: "org-1",
      legacyIdentityId: null,
      authMethod: {
        method: ResourceAuthMethodType.Aws,
        allowedPrincipalArns: "arn:aws:iam::1:role/*",
        allowedAccountIds: "1"
      }
    });

    expect(view).toEqual({
      method: ResourceAuthMethodType.Aws,
      config: {
        id: expect.any(String) as string,
        allowedPrincipalArns: "arn:aws:iam::1:role/*",
        allowedAccountIds: "1",
        createdAt: expect.any(Date) as Date,
        updatedAt: expect.any(Date) as Date
      }
    });
  });

  test("a seeded Kubernetes binding reports its CA and reviewer token", async () => {
    const { methods } = build();
    const encrypted = await methods.encryptKubernetesSecrets("org-1", { caCertificate: "ca", tokenReviewerJwt: "jwt" });
    await methods.seed({
      resource: gateway,
      authMethod: {
        method: ResourceAuthMethodType.Kubernetes,
        config: {
          kubernetesHost: "https://k8s.example.com",
          allowedNamespaces: "",
          allowedNames: "",
          allowedAudience: "",
          verifyTlsCertificate: true,
          ...encrypted
        }
      }
    });

    const view = await methods.getView({ resource: gateway, orgId: "org-1", legacyIdentityId: null });
    expect(view?.method === ResourceAuthMethodType.Kubernetes && view.config).toMatchObject({
      kubernetesHost: "https://k8s.example.com",
      caCertificate: "ca",
      hasTokenReviewerJwt: true
    });
  });

  test("logins answer what was seeded and access tokens are deterministic", async () => {
    const { login, tokens } = build();
    const input = { resource: gateway, orgId: "org-1", resourceName: "gw", jwt: "jwt" };
    login.succeedGcp(gateway, { configId: "config-1", serviceAccountEmail: "sa@example.com" });
    login.refuse(gateway, ResourceAuthMethodType.Kubernetes, new RuleViolationError({ message: "refused" }));

    expect(await login.verifyGcp(input)).toEqual({ configId: "config-1", serviceAccountEmail: "sa@example.com" });
    await expect(login.verifyKubernetes(input)).rejects.toThrow("refused");
    await expect(
      login.verifyAws({ ...input, iamHttpRequestMethod: "POST", iamRequestBody: "", iamRequestHeaders: "" })
    ).rejects.toThrow(RuleViolationError);

    expect(tokens.issueAccessToken({ resource: gateway, orgId: "org-1", tokenVersion: 2 })).toBe(
      "access:gateway:gateway-1:2"
    );
    expect(tokens.issued).toHaveLength(1);
  });
});
