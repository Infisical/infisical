import { describe, expect, it } from "vitest";

import { DEFAULT_TEMPLATE_CONSTRAINTS } from "@app/hooks/useCertificatePolicy";

import { buildManagedRequest } from "./buildManagedRequest";

describe("buildManagedRequest", () => {
  const build = (keyAlgorithm: string) =>
    buildManagedRequest({
      formData: {
        requestMethod: "managed",
        profileId: "profile-id",
        ttl: "30d",
        keyAlgorithm,
        signatureAlgorithm: "",
        keyUsages: { digital_signature: true, key_encipherment: true, key_agreement: true },
        extendedKeyUsages: {}
      } as never,
      isAdcsProfile: false,
      constraints: { ...DEFAULT_TEMPLATE_CONSTRAINTS, requiredKeyUsages: ["key_agreement"] }
    });

  it("drops encryption usages a composite key cannot carry but keeps them for a classical key", () => {
    expect(build("MLDSA65-ECDSA-P256-SHA512").attributes.keyUsages).toEqual([
      "digital_signature",
      "key_agreement"
    ]);
    expect(build("RSA_2048").attributes.keyUsages).toEqual([
      "digital_signature",
      "key_encipherment",
      "key_agreement"
    ]);
  });
});
