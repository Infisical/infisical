import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { randomId } from "@app/domains/lib/testing/integration/run";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";

import { ResourceAuthMethodType } from "../../../ce/models/auth-method";
import { ResourceType, TResourceRef } from "../../../ce/models/resource-ref";
import { ResourceAuthEeModule } from "../../module";

describe("ResourceAuthMethodService.within", () => {
  const h = setupIntegration();

  const build = () =>
    new ResourceAuthEeModule({
      db: h.db,
      kmsDataKeyService: new FakeKmsCore().kmsDataKeyService,
      envConfig: { AUTH_SECRET: "integration-auth-secret" }
    });

  const newGateway = async (): Promise<{ resource: TResourceRef; orgId: string }> => {
    const org = await h.factories.organization();
    const [gateway] = await h
      .db(TableName.GatewayV2)
      .insert({ orgId: org.id, name: `gw-${randomId()}` })
      .returning("id");
    return { resource: { type: ResourceType.Gateway, id: gateway.id as string }, orgId: org.id };
  };

  test("should drop the binding when the owner's transaction rolls back", async () => {
    // Setup
    const { resourceAuthMethodService } = build();
    const { resource } = await newGateway();

    // Action
    const result = h.db.transaction(async (trx) => {
      await resourceAuthMethodService
        .within(sealKnexTransaction(trx))
        .bind({ resource, authMethod: { method: ResourceAuthMethodType.Token } });
      throw new Error("owner create failed");
    });

    // Assert
    await expect(result).rejects.toThrow("owner create failed");
    const rows = await h.db(TableName.ResourceAuthMethod).where({ gatewayId: resource.id });
    expect(rows).toHaveLength(0);
  });

  test("should let exactly one of two concurrent token logins consume the token", async () => {
    // Setup
    const { resourceAuthMethodService, resourceTokenService, resourceLoginService } = build();
    const { resource, orgId } = await newGateway();
    await h.db.transaction((trx) =>
      resourceAuthMethodService
        .within(sealKnexTransaction(trx))
        .bind({ resource, authMethod: { method: ResourceAuthMethodType.Token } })
    );
    const { token } = await resourceTokenService.mintEnrollmentToken({ resource, orgId });
    const { enrollmentTokenId } = await resourceLoginService.verifyEnrollmentToken({
      token,
      expectedResourceType: ResourceType.Gateway
    });

    // Action
    const consume = () =>
      h.db.transaction((trx) =>
        resourceAuthMethodService.within(sealKnexTransaction(trx)).consumeEnrollmentToken(enrollmentTokenId)
      );
    const results = await Promise.allSettled([consume(), consume()]);

    // Assert
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({
      message: "Enrollment token has already been used"
    });
  });
});
