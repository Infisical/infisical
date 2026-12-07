import crypto from "node:crypto";

import * as x509 from "@peculiar/x509";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { IdentityAuthMethod } from "@app/db/schemas";
import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { AccessTokenPolicy } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { TlsCertAuth } from "../../models/tls-cert-auth";
import { FakeAuthMethodAdminService } from "../../testing/fake-auth-method-admin-service";
import { FakeIdentityLoginService } from "../../testing/fake-identity-login-service";
import { buildActor, ORG_ID } from "../../testing/identity-services-fixture";
import {
  CLIENT_AUTH_EKU,
  clientCertificateHeader,
  ekuExtension,
  generateKeys,
  makeIntermediate,
  makeLeaf,
  makeRoot,
  permittedDnsConstraint,
  permittedUriConstraint,
  SERVER_AUTH_EKU,
  TTestCertificate,
  toPem,
  UNDECODABLE_PEM
} from "../../testing/test-certificates";
import { TlsCertAuthService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const AUTH_METHOD = IdentityAuthMethod.TLS_CERT_AUTH;

const POLICY_SETTINGS = {
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenTrustedIps: [{ ipAddress: "0.0.0.0/0" }, { ipAddress: "::/0" }]
};

const CLIENT = { ipAddress: "203.0.113.7" };

const build = async () => {
  const admin = new FakeAuthMethodAdminService();
  const loginService = new FakeIdentityLoginService(admin.stores.identityStore, admin.accessTokenService);
  const kms = new FakeKmsCore();
  const service = new TlsCertAuthService({
    tlsCertAuthStore: admin.stores.tlsCertAuthStore,
    kmsDataKeyService: kms.kmsDataKeyService,
    accessTokenService: admin.accessTokenService,
    identityLoginService: loginService,
    authMethodAdminService: admin
  });

  const identity = Identity.create({ name: "tls-identity", orgId: ORG_ID });
  await admin.stores.identityStore.insert(identity);
  loginService.seedOrg({ id: ORG_ID, name: "org", slug: "org", rootOrgId: null, parentOrgId: null });
  admin.seedManaged({ identity, orgId: ORG_ID, authMethods: [] });

  const attach = async (
    ca: TTestCertificate,
    settings: {
      verifyClientCertificateChain?: boolean;
      bindAccessTokenToCertificate?: boolean;
      allowedCommonNames?: string | null;
      allowedSubjectAltNames?: string[] | null;
    } = {}
  ) => {
    const attached = await service.attach({
      actor: buildActor(),
      identityId: identity.id,
      caCertificate: toPem(ca.cert),
      ...POLICY_SETTINGS,
      ...settings
    });
    admin.seedManaged({ identity, orgId: ORG_ID, authMethods: [AUTH_METHOD] });
    return attached;
  };

  // Stores a config as an older release could have, bypassing the checks attach makes today.
  const seedStored = async (caPem: string) => {
    const { encryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: ORG_ID
    });
    await admin.stores.tlsCertAuthStore.insert(
      TlsCertAuth.create({
        identityId: identity.id,
        policy: AccessTokenPolicy.create({ ...POLICY_SETTINGS, accessTokenPeriod: 0, accessTokenTrustedIps: [] }),
        encryptedCaCertificate: encryptor({ plainText: Buffer.from(caPem) }).cipherTextBlob,
        allowedCommonNames: null,
        allowedSubjectAltNames: null,
        verifyClientCertificateChain: false,
        bindAccessTokenToCertificate: false
      })
    );
    admin.seedManaged({ identity, orgId: ORG_ID, authMethods: [AUTH_METHOD] });
  };

  const login = (clientCertificate: string) =>
    service.login({ identityId: identity.id, clientCertificate, client: CLIENT });

  return { service, admin, identity, attach, seedStored, login };
};

const refusalOf = (identity: Identity, reasonCode: string, message: string) => ({
  message,
  details: { reasonCode, identityId: identity.id, orgId: ORG_ID, identityName: identity.name }
});

const thumbprint = (cert: x509.X509Certificate) =>
  crypto.createHash("sha256").update(Buffer.from(cert.rawData)).digest("base64url");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("TlsCertAuthService.login in direct issuer mode", () => {
  test("should issue a token for a client certificate the configured CA issued", async () => {
    // Setup
    const ca = await makeRoot("Direct Mode CA");
    const leaf = await makeLeaf("workload", ca, { usages: [CLIENT_AUTH_EKU] });
    const { admin, identity, attach, login } = await build();
    await attach(ca);

    // Action
    const result = await login(clientCertificateHeader([leaf.cert]));

    // Assert
    expect(result.tlsCertAuth.identityId).toBe(identity.id);
    expect(admin.accessTokenService.issued[0].input).toMatchObject({
      identityId: identity.id,
      authMethod: AUTH_METHOD
    });
    expect(admin.accessTokenService.issued[0].input.cnf).toBeUndefined();
  });

  test("should refuse a client certificate whose extended key usage omits client authentication", async () => {
    // Setup
    const ca = await makeRoot("Direct Mode CA");
    const leaf = await makeLeaf("workload", ca, { usages: [SERVER_AUTH_EKU] });
    const { identity, attach, login } = await build();
    await attach(ca);

    // Action
    const result = login(clientCertificateHeader([leaf.cert]));

    // Assert
    await expect(result).rejects.toBeInstanceOf(AuthenticationRefusedError);
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "client_auth_usage_not_allowed",
        "Access denied: the client certificate is not valid for client authentication."
      )
    );
  });

  test("should refuse a client certificate another CA issued", async () => {
    // Setup
    const ca = await makeRoot("Direct Mode CA");
    const otherCa = await makeRoot("Other CA");
    const leaf = await makeLeaf("workload", otherCa, { usages: [CLIENT_AUTH_EKU] });
    const { identity, attach, login } = await build();
    await attach(ca);

    // Action
    const result = login(clientCertificateHeader([leaf.cert]));

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(identity, "ca_verification_failed", "Access denied: Certificate not issued by the provided CA.")
    );
  });

  test("should refuse the CA certificate itself as a client certificate", async () => {
    // Setup
    const ca = await makeRoot("Direct Mode CA");
    const { identity, attach, login } = await build();
    await attach(ca);

    // Action
    const result = login(clientCertificateHeader([ca.cert]));

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "ca_certificate_not_allowed",
        "Access denied: a CA certificate cannot be used as a client certificate."
      )
    );
  });

  test("should log in with a leaf under a CA whose URI name constraint is a domain", async () => {
    // Setup
    const ca = await makeRoot("Domain URI CA", [permittedUriConstraint(["example.org"])]);
    const leaf = await makeLeaf("workload", ca, {
      usages: [CLIENT_AUTH_EKU],
      uri: "spiffe://example.org/ns/default/sa/svc"
    });
    const { attach, login } = await build();
    await attach(ca);

    // Action
    const result = login(clientCertificateHeader([leaf.cert]));

    // Assert
    await expect(result).resolves.toMatchObject({ accessToken: expect.any(String) as string });
  });

  test("should refuse a common name outside the allow list and accept one inside it", async () => {
    // Setup
    const ca = await makeRoot("Names CA");
    const allowed = await makeLeaf("client-a", ca, { usages: [CLIENT_AUTH_EKU] });
    const refused = await makeLeaf("client-z", ca, { usages: [CLIENT_AUTH_EKU] });
    const { identity, attach, login } = await build();
    await attach(ca, { allowedCommonNames: "client-a,client-b" });

    // Action
    const accepted = login(clientCertificateHeader([allowed.cert]));
    const rejected = login(clientCertificateHeader([refused.cert]));

    // Assert
    await expect(accepted).resolves.toMatchObject({ accessToken: expect.any(String) as string });
    await expect(rejected).rejects.toMatchObject(
      refusalOf(identity, "common_name_not_allowed", "Access denied: TLS Certificate Auth common name not allowed.")
    );
  });

  test("should refuse a subject alternative name outside the allow list", async () => {
    // Setup
    const ca = await makeRoot("Names CA");
    const leaf = await makeLeaf("workload", ca, { usages: [CLIENT_AUTH_EKU], dnsName: "other.example.com" });
    const { identity, attach, login } = await build();
    await attach(ca, { allowedSubjectAltNames: ["DNS:client.example.com"] });

    // Action
    const result = login(clientCertificateHeader([leaf.cert]));

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "subject_alt_name_not_allowed",
        "Access denied: TLS Certificate Auth subject alternative name not allowed."
      )
    );
  });

  test("should answer an identity without TLS certificate auth as not found", async () => {
    // Setup
    const { login } = await build();

    // Action
    const result = login("anything");

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "TLS Certificate auth method not found for identity, did you configure TLS Certificate auth?"
    });
  });
});

describe("TlsCertAuthService.login in trust anchor mode", () => {
  test("should issue a token for a leaf presented with its intermediate", async () => {
    // Setup
    const root = await makeRoot("Stable Root CA");
    const intermediate = await makeIntermediate("Rotating Intermediate CA", root);
    const leaf = await makeLeaf("workload", intermediate, { usages: [CLIENT_AUTH_EKU] });
    const { attach, login } = await build();
    await attach(root, { verifyClientCertificateChain: true });

    // Action
    const result = login(clientCertificateHeader([leaf.cert, intermediate.cert]));

    // Assert
    await expect(result).resolves.toMatchObject({ accessToken: expect.any(String) as string });
  });

  test("should say no intermediates were forwarded when the chain cannot be built without them", async () => {
    // Setup
    const root = await makeRoot("Stable Root CA");
    const intermediate = await makeIntermediate("Rotating Intermediate CA", root);
    const leaf = await makeLeaf("workload", intermediate, { usages: [CLIENT_AUTH_EKU] });
    const { identity, attach, login } = await build();
    await attach(root, { verifyClientCertificateChain: true });

    // Action
    const result = login(clientCertificateHeader([leaf.cert]));

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "ca_verification_failed",
        "Access denied: Certificate chain could not be validated against the provided CA. No intermediate certificates were forwarded with the client certificate. If an intermediate CA issued it, the proxy must forward the intermediates too."
      )
    );
  });

  test("should refuse a chain through an intermediate that may not delegate client authentication", async () => {
    // Setup
    const root = await makeRoot("Stable Root CA");
    const serverOnly = await makeIntermediate("ServerAuth Only Intermediate", root, {
      extraExtensions: [ekuExtension([SERVER_AUTH_EKU])]
    });
    const leaf = await makeLeaf("workload", serverOnly, { usages: [CLIENT_AUTH_EKU] });
    const { identity, attach, login } = await build();
    await attach(root, { verifyClientCertificateChain: true });

    // Action
    const result = login(clientCertificateHeader([leaf.cert, serverOnly.cert]));

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "issuer_client_auth_usage_not_allowed",
        "Access denied: A CA in the certificate chain is not permitted to issue client authentication certificates."
      )
    );
  });

  test("should refuse a leaf named outside its issuing CA's permitted namespace", async () => {
    // Setup
    const root = await makeRoot("Stable Root CA");
    const constrained = await makeIntermediate("Constrained Intermediate CA", root, {
      extraExtensions: [permittedDnsConstraint(["team-a.example.com"])]
    });
    const leaf = await makeLeaf("victim.example.com", constrained, {
      usages: [CLIENT_AUTH_EKU],
      dnsName: "victim.example.com"
    });
    const { identity, attach, login } = await build();
    await attach(root, { verifyClientCertificateChain: true });

    // Action
    const result = login(clientCertificateHeader([leaf.cert, constrained.cert]));

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "name_constraint_violation",
        "Access denied: The client certificate's name is outside the namespace its issuing CA is permitted to certify."
      )
    );
  });

  // The anchor is screened when it is configured, but a presented intermediate is not, so the login has to report the
  // CA rather than the client's name.
  test("should refuse a chain through an intermediate whose URI name constraint is not a domain", async () => {
    // Setup
    const root = await makeRoot("Stable Root CA");
    const constrained = await makeIntermediate("Scheme URI Intermediate CA", root, {
      extraExtensions: [permittedUriConstraint(["spiffe://example.org"])]
    });
    const leaf = await makeLeaf("workload", constrained, {
      usages: [CLIENT_AUTH_EKU],
      uri: "spiffe://example.org/ns/default/sa/svc"
    });
    const { identity, attach, login } = await build();
    await attach(root, { verifyClientCertificateChain: true });

    // Action
    const result = login(clientCertificateHeader([leaf.cert, constrained.cert]));

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "unsupported_name_constraint",
        "Access denied: A CA in the certificate chain restricts a URI name that is not a fully qualified domain name, so no client certificate can satisfy it."
      )
    );
  });

  test("should refuse a chain deeper than a CA's path length permits", async () => {
    // Setup
    const root = await makeRoot("Stable Root CA");
    const limited = await makeIntermediate("PathLen Zero CA", root, { pathLength: 0 });
    const extra = await makeIntermediate("Extra Intermediate CA", limited);
    const leaf = await makeLeaf("workload", extra, { usages: [CLIENT_AUTH_EKU] });
    const { identity, attach, login } = await build();
    await attach(root, { verifyClientCertificateChain: true });

    // Action
    const result = login(clientCertificateHeader([leaf.cert, limited.cert, extra.cert]));

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "path_length_exceeded",
        "Access denied: The certificate chain has more intermediate CAs than a CA in it permits."
      )
    );
  });

  // The copy of the issuing CA under the pathLen:0 parent is presented first, so a search that commits to the first
  // signature-valid path would refuse a client that has a valid path through the unconstrained parent.
  test("should issue a token when a cross-signed alternative path satisfies the constraints", async () => {
    // Setup
    const root = await makeRoot("Stable Root CA");
    const constrainedParent = await makeIntermediate("PathLen Zero Parent CA", root, { pathLength: 0 });
    const openParent = await makeIntermediate("Unconstrained Parent CA", root);
    const sharedKeys = await generateKeys();
    const viaConstrained = await makeIntermediate("Shared Issuing CA", constrainedParent, { keys: sharedKeys });
    const viaOpen = await makeIntermediate("Shared Issuing CA", openParent, { keys: sharedKeys });
    const leaf = await makeLeaf("workload", viaOpen, { usages: [CLIENT_AUTH_EKU] });
    const { attach, login } = await build();
    await attach(root, { verifyClientCertificateChain: true });

    // Action
    const result = login(
      clientCertificateHeader([leaf.cert, constrainedParent.cert, openParent.cert, viaConstrained.cert, viaOpen.cert])
    );

    // Assert
    await expect(result).resolves.toMatchObject({ accessToken: expect.any(String) as string });
  });
});

// Each must reach the caller as a 400 or 401 it can act on, never a 500, which would also keep the attempt out of the
// audit log.
describe("TlsCertAuthService.login with malformed certificate material", () => {
  test("should refuse a header that is not URL-encoded as a malformed request", async () => {
    // Setup
    const ca = await makeRoot("Malformed Header CA");
    const { attach, login } = await build();
    await attach(ca);

    // Action
    const result = login("%zz-----BEGIN CERTIFICATE-----");

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message:
        "Malformed client certificate header: the value is not valid URL-encoded data. The TLS-terminating proxy must URL-encode the certificate chain it forwards."
    });
  });

  test("should refuse a header that carries no certificate as a malformed request", async () => {
    // Setup
    const ca = await makeRoot("Empty Header CA");
    const { attach, login } = await build();
    await attach(ca);

    // Action
    const result = login("not-a-certificate");

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "BadRequest",
      message: "No valid certificates found in the chain"
    });
  });

  test("should refuse a client certificate that cannot be decoded", async () => {
    // Setup
    const ca = await makeRoot("Undecodable Leaf CA");
    const { identity, attach, login } = await build();
    await attach(ca);

    // Action
    const result = login(encodeURIComponent(UNDECODABLE_PEM));

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(identity, "certificate_decode_failed", "Access denied: the client certificate could not be decoded.")
    );
  });

  test("should refuse a presented chain carrying a certificate that cannot be decoded", async () => {
    // Setup
    const root = await makeRoot("Undecodable Chain Root CA");
    const intermediate = await makeIntermediate("Rotating Intermediate CA", root);
    const leaf = await makeLeaf("workload", intermediate, { usages: [CLIENT_AUTH_EKU] });
    const { identity, attach, login } = await build();
    await attach(root, { verifyClientCertificateChain: true });

    // Action
    const result = login(encodeURIComponent(toPem(leaf.cert) + toPem(intermediate.cert) + UNDECODABLE_PEM));

    // Assert
    await expect(result).rejects.toMatchObject(
      refusalOf(
        identity,
        "certificate_decode_failed",
        "Access denied: a CA certificate in the presented chain could not be decoded."
      )
    );
  });
});

describe("TlsCertAuthService.login with certificate-bound tokens", () => {
  test("should bind the token to the certificate it logged in with", async () => {
    // Setup
    const ca = await makeRoot("Binding CA");
    const leaf = await makeLeaf("workload", ca, { usages: [CLIENT_AUTH_EKU] });
    const { admin, attach, login } = await build();
    await attach(ca, { bindAccessTokenToCertificate: true });

    // Action
    await login(clientCertificateHeader([leaf.cert]));

    // Assert
    expect(admin.accessTokenService.issued[0].input.cnf).toEqual({ "x5t#S256": thumbprint(leaf.cert) });
  });
});

describe("TlsCertAuthService.attach", () => {
  test("should store the CA encrypted, emit the change and check EditAuth", async () => {
    // Setup
    const ca = await makeRoot("Attach CA");
    const { service, admin, identity, attach } = await build();

    // Action
    const attached = await attach(ca, { allowedSubjectAltNames: ["DNS:client.example.com"] });
    const read = await service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(attached).toMatchObject({
      identityId: identity.id,
      orgId: ORG_ID,
      allowedCommonNames: null,
      allowedSubjectAltNames: JSON.stringify(["DNS:client.example.com"]),
      verifyClientCertificateChain: false,
      bindAccessTokenToCertificate: false
    });
    expect(attached.encryptedCaCertificate.toString()).not.toContain("BEGIN CERTIFICATE");
    expect(read.caCertificate).toBe(toPem(ca.cert));
    expect(admin.checks[0]).toEqual({ identityId: identity.id, action: OrgPermissionIdentityActions.EditAuth });
    expect(admin.emitted[0].data).toMatchObject({ change: IdentityAuthMethodChange.Added, authMethod: AUTH_METHOD });
  });

  // A CA that cannot delegate client authentication is refused when it is configured, so the operator finds out then
  // rather than through a login failure they have to trace back to it.
  test("should refuse a CA that may not issue for client authentication and store nothing", async () => {
    // Setup
    const ca = await makeRoot("ServerAuth Only CA", [ekuExtension([SERVER_AUTH_EKU])]);
    const { admin, identity, attach } = await build();

    // Action
    const result = attach(ca);

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message:
        "CA certificate's extended key usage does not include client authentication, so no certificate it issues could be used to log in. Provide a CA certificate that permits client authentication."
    });
    expect(await admin.stores.tlsCertAuthStore.findByIdentityId(identity.id)).toBeNull();
  });

  // A URI name constraint restricts the host, so one written the way a SPIFFE ID looks matches nothing and would deny
  // every login.
  test("should refuse a CA whose URI name constraint is not a domain", async () => {
    // Setup
    const ca = await makeRoot("Scheme URI CA", [permittedUriConstraint(["spiffe://example.org"])]);
    const { attach } = await build();

    // Action
    const result = attach(ca);

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: expect.stringContaining("is not a fully qualified domain name") as string
    });
  });

  test("should refuse an identity that already has TLS certificate auth", async () => {
    // Setup
    const ca = await makeRoot("Attach CA");
    const { attach } = await build();
    await attach(ca);

    // Action
    const result = attach(ca);

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "Failed to add TLS Certificate Auth to already configured identity"
    });
  });
});

describe("TlsCertAuthService.update", () => {
  test("should revoke the method's tokens when binding is turned on, and not when it is saved again", async () => {
    // Setup
    const ca = await makeRoot("Revocation CA");
    const { service, admin, identity, attach } = await build();
    await attach(ca);

    // Action
    await service.update({ actor: buildActor(), identityId: identity.id, bindAccessTokenToCertificate: true });
    await service.update({ actor: buildActor(), identityId: identity.id, bindAccessTokenToCertificate: true });

    // Assert
    expect(admin.accessTokenService.revokedAuthMethods).toEqual([{ identityId: identity.id, authMethod: AUTH_METHOD }]);
    expect(admin.accessTokenService.bumpedVersions).toEqual([identity.id]);
    expect(admin.emitted.map((event) => event.data)).toEqual([
      expect.objectContaining({ change: IdentityAuthMethodChange.Added }),
      expect.objectContaining({ change: IdentityAuthMethodChange.Updated }),
      expect.objectContaining({ change: IdentityAuthMethodChange.Updated })
    ]);
  });

  test("should clear an allow list given null and keep one left out", async () => {
    // Setup
    const ca = await makeRoot("Names CA");
    const { service, identity, attach } = await build();
    await attach(ca, { allowedCommonNames: "client-a", allowedSubjectAltNames: ["DNS:client.example.com"] });

    // Action
    const updated = await service.update({ actor: buildActor(), identityId: identity.id, allowedCommonNames: null });

    // Assert
    expect(updated).toMatchObject({
      allowedCommonNames: null,
      allowedSubjectAltNames: JSON.stringify(["DNS:client.example.com"])
    });
  });

  test("should accept the stored CA again, re-wrapped, without re-checking it", async () => {
    // Setup
    const unusable = await makeRoot("ServerAuth Only CA", [ekuExtension([SERVER_AUTH_EKU])]);
    const { service, identity, seedStored } = await build();
    await seedStored(toPem(unusable.cert));

    // Action
    const result = service.update({
      actor: buildActor(),
      identityId: identity.id,
      caCertificate: toPem(unusable.cert).replace(/\n/g, "\r\n")
    });

    // Assert
    await expect(result).resolves.toMatchObject({ identityId: identity.id });
  });

  test("should check a different CA before storing it", async () => {
    // Setup
    const ca = await makeRoot("Good CA");
    const unusable = await makeRoot("ServerAuth Only CA", [ekuExtension([SERVER_AUTH_EKU])]);
    const { service, identity, attach } = await build();
    await attach(ca);

    // Action
    const result = service.update({
      actor: buildActor(),
      identityId: identity.id,
      caCertificate: toPem(unusable.cert)
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: expect.stringContaining("does not include client authentication") as string
    });
    await expect(service.get({ actor: buildActor(), identityId: identity.id })).resolves.toMatchObject({
      caCertificate: toPem(ca.cert)
    });
  });

  test("should answer an identity without TLS certificate auth as not found", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.update({ actor: buildActor(), identityId: identity.id, accessTokenTTL: 60 });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: "The identity does not have TLS Certificate Auth attached"
    });
  });
});

describe("TlsCertAuthService.get", () => {
  test("should refuse an identity without TLS certificate auth and check Read", async () => {
    // Setup
    const { service, admin, identity } = await build();

    // Action
    const result = service.get({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have TLS Certificate Auth attached"
    });
    expect(admin.checks).toEqual([{ identityId: identity.id, action: OrgPermissionIdentityActions.Read }]);
  });
});

describe("TlsCertAuthService.revoke", () => {
  test("should delete the config, emit the change and check RevokeAuth", async () => {
    // Setup
    const ca = await makeRoot("Revoke CA");
    const { service, admin, identity, attach } = await build();
    await attach(ca);

    // Action
    const revoked = await service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    expect(revoked).toMatchObject({ identityId: identity.id, orgId: ORG_ID });
    expect(await admin.stores.tlsCertAuthStore.findByIdentityId(identity.id)).toBeNull();
    expect(admin.checks.at(-1)).toEqual({ identityId: identity.id, action: OrgPermissionIdentityActions.RevokeAuth });
    expect(admin.emitted.at(-1)?.data).toMatchObject({ change: IdentityAuthMethodChange.Removed });
  });

  test("should refuse an identity without TLS certificate auth", async () => {
    // Setup
    const { service, identity } = await build();

    // Action
    const result = service.revoke({ actor: buildActor(), identityId: identity.id });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message: "The identity does not have TLS Certificate auth"
    });
  });
});
