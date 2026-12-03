import { randomUUID } from "node:crypto";

import { ResourceType } from "../../ce/models/resource-ref";
import { EnrollmentToken } from "../models/enrollment-token";
import { TEnrollmentTokenStore } from "../services/dependencies";
import { InMemoryEnrollmentTokenStore } from "./in-memory-enrollment-token-store";

export type TEnrollmentTokenStoreFixture = {
  enrollmentTokenStore: TEnrollmentTokenStore;
  // A token row needs a binding and an org to point at.
  newBinding: () => Promise<{ bindingId: string; orgId: string }>;
};

export const inMemoryEnrollmentTokenStoreFixture = async (): Promise<TEnrollmentTokenStoreFixture> => ({
  enrollmentTokenStore: new InMemoryEnrollmentTokenStore(),
  newBinding: async () => ({ bindingId: randomUUID(), orgId: randomUUID() })
});

const issue = ({ bindingId, orgId }: { bindingId: string; orgId: string }) =>
  EnrollmentToken.issue({ orgId, bindingId, resourceType: ResourceType.Gateway });

export const describeEnrollmentTokenStoreContract = (
  name: string,
  setup: () => Promise<TEnrollmentTokenStoreFixture>
) => {
  describe(`EnrollmentTokenStore contract: ${name}`, () => {
    test("should insert a token and find it by its hash", async () => {
      // Setup
      const { enrollmentTokenStore, newBinding } = await setup();
      const binding = await newBinding();
      const { token, plainToken } = issue(binding);
      await enrollmentTokenStore.insert(token);

      // Action
      const found = await enrollmentTokenStore.findByHash(EnrollmentToken.hash(plainToken));

      // Assert
      expect(found?.toJSON()).toEqual({
        ...token.toJSON(),
        expiresAt: expect.any(Date) as Date,
        createdAt: expect.any(Date) as Date,
        updatedAt: expect.any(Date) as Date
      });
      expect(found?.bindingId).toBe(binding.bindingId);
      expect(found?.expiresAt.getTime()).toBe(token.expiresAt.getTime());
    });

    test("should find nothing for a hash it doesn't hold", async () => {
      // Setup
      const { enrollmentTokenStore, newBinding } = await setup();
      await enrollmentTokenStore.insert(issue(await newBinding()).token);

      // Action
      const found = await enrollmentTokenStore.findByHash(EnrollmentToken.hash("gwe_unknown"));

      // Assert
      expect(found).toBeNull();
    });

    test("should report a binding as pending only while it holds a token", async () => {
      // Setup
      const { enrollmentTokenStore, newBinding } = await setup();
      const binding = await newBinding();
      const other = await newBinding();
      const before = await enrollmentTokenStore.hasPending(binding.bindingId);
      const { token } = issue(binding);

      // Action
      await enrollmentTokenStore.insert(token);
      const during = await enrollmentTokenStore.hasPending(binding.bindingId);
      const otherDuring = await enrollmentTokenStore.hasPending(other.bindingId);
      await enrollmentTokenStore.deleteById(token.id);
      const after = await enrollmentTokenStore.hasPending(binding.bindingId);
      const notUuid = await enrollmentTokenStore.hasPending("not-a-uuid");

      // Assert
      expect([before, during, otherDuring, after, notUuid]).toEqual([false, true, false, false, false]);
    });

    test("should delete a token once and report a second delete as already gone", async () => {
      // Setup
      const { enrollmentTokenStore, newBinding } = await setup();
      const { token, plainToken } = issue(await newBinding());
      await enrollmentTokenStore.insert(token);

      // Action
      const first = await enrollmentTokenStore.deleteById(token.id);
      const second = await enrollmentTokenStore.deleteById(token.id);
      const unknown = await enrollmentTokenStore.deleteById(randomUUID());

      // Assert
      expect([first, second, unknown]).toEqual([true, false, false]);
      expect(await enrollmentTokenStore.findByHash(EnrollmentToken.hash(plainToken))).toBeNull();
    });

    test("should delete only the given binding's tokens and count them", async () => {
      // Setup
      const { enrollmentTokenStore, newBinding } = await setup();
      const binding = await newBinding();
      const other = await newBinding();
      await enrollmentTokenStore.insert(issue(binding).token);
      await enrollmentTokenStore.insert(issue(binding).token);
      const kept = issue(other);
      await enrollmentTokenStore.insert(kept.token);

      // Action
      const deleted = await enrollmentTokenStore.deleteForBinding(binding.bindingId);
      const again = await enrollmentTokenStore.deleteForBinding(binding.bindingId);

      // Assert
      expect([deleted, again]).toEqual([2, 0]);
      expect(await enrollmentTokenStore.hasPending(binding.bindingId)).toBe(false);
      expect(await enrollmentTokenStore.hasPending(other.bindingId)).toBe(true);
      expect(await enrollmentTokenStore.findByHash(kept.token.tokenHash)).not.toBeNull();
    });
  });
};
