import { describe, expect, test } from "vitest";
import { z } from "zod";

import {
  CertExtendedKeyUsageType,
  CertKeyUsageType,
  MAX_IMPORT_PEM_LENGTH
} from "@app/services/certificate-common/certificate-constants";

import { registerCertificatePolicyRouter } from "./certificate-policy-router";
import { registerCertificateProfilesRouter } from "./certificate-profiles-router";
import { registerCertificateRouter } from "./certificate-router";
import { registerPkiApplicationUserMembershipRouter } from "./pki-application-membership-routers/users-router";
import { registerPkiApplicationProfileRoutes } from "./pki-application-profile-router";
import { registerPkiApplicationRouter } from "./pki-application-router";
import { registerSignerUserMembershipRouter } from "./signer-membership-routers/users-router";
import { registerSignerLifecycleRouter } from "./signer-routers/lifecycle-router";

type TRegister = (server: FastifyZodProvider) => Promise<void>;
type TRoute = { method: string; url: string; schema?: { body?: z.ZodTypeAny } };

const bodySchemaOf = async (register: TRegister, method: string, url: string) => {
  const routes: TRoute[] = [];
  const server = new Proxy(
    { route: (route: TRoute) => routes.push(route) },
    { get: (target, property) => (property in target ? target[property as keyof typeof target] : () => undefined) }
  );
  await register(server as unknown as FastifyZodProvider);
  const route = routes.find((candidate) => candidate.method === method && candidate.url === url);
  if (!route?.schema?.body) throw new Error(`No body schema for ${method} ${url}`);
  return route.schema.body;
};

const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const many = <T>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));
const pem = (length: number) => "a".repeat(length);

const tooBigAt = (schema: z.ZodTypeAny, input: unknown, path: (string | number)[]) => {
  const result = schema.safeParse(input);
  if (result.success) return false;
  return result.error.issues.some(
    (issue) => issue.code === z.ZodIssueCode.too_big && issue.path.join(".") === path.join(".")
  );
};

type TBoundCase = [
  name: string,
  route: [register: TRegister, method: string, url: string],
  build: (count: number) => unknown,
  bound: number,
  path: (string | number)[]
];

const policy: TBoundCase[1] = [registerCertificatePolicyRouter, "POST", "/"];
const profile: TBoundCase[1] = [registerCertificateProfilesRouter, "POST", "/"];
const importCertificate: TBoundCase[1] = [registerCertificateRouter, "POST", "/import-certificate"];
const createApplication: TBoundCase[1] = [registerPkiApplicationRouter, "POST", "/"];
const attachProfiles: TBoundCase[1] = [registerPkiApplicationProfileRoutes, "POST", "/:applicationId/profiles"];
const addApplicationUsers: TBoundCase[1] = [
  registerPkiApplicationUserMembershipRouter,
  "POST",
  "/:applicationId/users"
];
const addSignerUsers: TBoundCase[1] = [registerSignerUserMembershipRouter, "POST", "/:signerId/users"];
const createSigner: TBoundCase[1] = [registerSignerLifecycleRouter, "POST", "/"];

const sanRule = (allowed: string[]) => ({ type: "dns_name", allowed });
const emails = (count: number) => many(count, (index) => `user${index}@example.com`);

const cases: TBoundCase[] = [
  [
    "policy key usages allowed",
    policy,
    (n) => ({ keyUsages: { allowed: many(n, () => CertKeyUsageType.DIGITAL_SIGNATURE) } }),
    100,
    ["keyUsages", "allowed"]
  ],
  [
    "policy extended key usages denied",
    policy,
    (n) => ({ extendedKeyUsages: { denied: many(n, () => CertExtendedKeyUsageType.SERVER_AUTH) } }),
    100,
    ["extendedKeyUsages", "denied"]
  ],
  ["policy SAN rules", policy, (n) => ({ sans: many(n, () => sanRule(["example.com"])) }), 100, ["sans"]],
  [
    "policy SAN rule values",
    policy,
    (n) => ({ sans: [sanRule(many(n, (index) => `h${index}.example.com`))] }),
    100,
    ["sans", 0, "allowed"]
  ],
  [
    "policy SAN rule value length",
    policy,
    (n) => ({ sans: [sanRule(["a".repeat(n)])] }),
    255,
    ["sans", 0, "allowed", 0]
  ],
  [
    "profile default key usages",
    profile,
    (n) => ({ defaults: { keyUsages: many(n, () => CertKeyUsageType.DIGITAL_SIGNATURE) } }),
    100,
    ["defaults", "keyUsages"]
  ],
  [
    "profile default extended key usages",
    profile,
    (n) => ({ defaults: { extendedKeyUsages: many(n, () => CertExtendedKeyUsageType.SERVER_AUTH) } }),
    100,
    ["defaults", "extendedKeyUsages"]
  ],
  [
    "profile default SANs",
    profile,
    (n) => ({ defaults: { subjectAltNames: many(n, () => ({ type: "dns_name", value: "example.com" })) } }),
    100,
    ["defaults", "subjectAltNames"]
  ],
  [
    "imported certificate PEM",
    importCertificate,
    (n) => ({ certificatePem: pem(n) }),
    MAX_IMPORT_PEM_LENGTH,
    ["certificatePem"]
  ],
  [
    "imported private key PEM",
    importCertificate,
    (n) => ({ certificatePem: "x", privateKeyPem: pem(n) }),
    MAX_IMPORT_PEM_LENGTH,
    ["privateKeyPem"]
  ],
  [
    "imported chain PEM",
    importCertificate,
    (n) => ({ certificatePem: "x", chainPem: pem(n) }),
    MAX_IMPORT_PEM_LENGTH,
    ["chainPem"]
  ],
  [
    "application create profile IDs",
    createApplication,
    (n) => ({ name: "app", profileIds: many(n, uuid) }),
    100,
    ["profileIds"]
  ],
  ["application attach profile IDs", attachProfiles, (n) => ({ profileIds: many(n, uuid) }), 100, ["profileIds"]],
  ["application member user IDs", addApplicationUsers, (n) => ({ userIds: many(n, uuid) }), 100, ["userIds"]],
  ["application member emails", addApplicationUsers, (n) => ({ emails: emails(n) }), 100, ["emails"]],
  ["signer member user IDs", addSignerUsers, (n) => ({ userIds: many(n, uuid) }), 100, ["userIds"]],
  ["signer member emails", addSignerUsers, (n) => ({ emails: emails(n) }), 100, ["emails"]],
  [
    "signer create members",
    createSigner,
    (n) => ({ name: "signer", members: many(n, (index) => ({ kind: "user", id: uuid(index), role: "operator" })) }),
    100,
    ["members"]
  ]
];

describe("PKI route input bounds", () => {
  test.each(cases)("%s accepts the bound and refuses one over", async (_name, route, build, bound, path) => {
    const schema = await bodySchemaOf(...route);
    expect(tooBigAt(schema, build(bound), path), "at the bound").toBe(false);
    expect(tooBigAt(schema, build(bound + 1), path), "one over the bound").toBe(true);
  });

  test("certificate import has room for a certificate signed with SLH-DSA-256f", async () => {
    const schema = await bodySchemaOf(...importCertificate);
    expect(schema.safeParse({ certificatePem: pem(68 * 1024) }).success).toBe(true);
  });
});
