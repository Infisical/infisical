import crypto from "node:crypto";

import * as asn1js from "asn1js";
import { ContentInfo, SignedData } from "pkijs";
import { beforeAll, describe, expect, test } from "vitest";

import { CmsSignedAttributesEncoding, verifyCmsSignedAttributes } from "./pki-scep-cms-fns";
import { buildCertRepFailure, buildCertRepPending } from "./pki-scep-message-builder";
import { ScepFailInfo } from "./pki-scep-types";
import { createScepTestIdentity, TScepTestIdentity } from "./pki-scep.test-utils";

const readSignedAttrs = (certRep: Buffer) => {
  const contentInfo = new ContentInfo({ schema: asn1js.fromBER(certRep).result });
  const signerInfo = new SignedData({ schema: contentInfo.content }).signerInfos[0];
  const signedAttributes = signerInfo.signedAttrs!;
  const attributes = signedAttributes.attributes.map((attribute) => Buffer.from(attribute.toSchema().toBER(false)));
  return { attributes, signedAttributes, signature: Buffer.from(signerInfo.signature.valueBlock.valueHexView) };
};

describe("buildSignedCertRep signed attributes", () => {
  let ra: TScepTestIdentity;
  let raCertDer: Buffer;
  let raPrivateKeyDer: Buffer;

  beforeAll(async () => {
    ra = await createScepTestIdentity("SCEP RA");
    raCertDer = Buffer.from(ra.certificate.toSchema().toBER(false));
    raPrivateKeyDer = ra.privateKey.export({ format: "der", type: "pkcs8" });
  });

  test.each([
    [
      "pending",
      () =>
        buildCertRepPending({
          raCertDer,
          raPrivateKeyDer,
          transactionId: "a-transaction-id",
          recipientNonce: crypto.randomBytes(16)
        })
    ],
    [
      "failure",
      () =>
        buildCertRepFailure({
          raCertDer,
          raPrivateKeyDer,
          transactionId: "a-transaction-id",
          recipientNonce: crypto.randomBytes(16),
          failInfo: ScepFailInfo.BadRequest
        })
    ]
  ])("sends the %s response's signed attributes in DER SET OF order and signs those bytes", (_, build) => {
    const { attributes, signedAttributes, signature } = readSignedAttrs(build());

    expect(attributes.length).toBeGreaterThan(2);
    expect(attributes).toEqual([...attributes].sort((a, b) => Buffer.compare(a, b)));

    const verified = verifyCmsSignedAttributes({
      signedAttributes,
      hash: "sha256",
      content: null,
      encoding: CmsSignedAttributesEncoding.Received
    });
    if (!("signedBytes" in verified)) throw new Error(`signed attributes failed to verify: ${verified.failure}`);
    expect(crypto.verify("sha256", verified.signedBytes, ra.publicKey, signature)).toBe(true);
  });
});
