import { StateConflictError } from "@app/domains/lib/errors";

import { AccessTokenPolicy } from "../models/access-token-policy";
import { TAuthMethodConfig } from "../models/auth-method-config";
import { TAuthMethodStore, TTemplateLinkedConfigStore } from "../services/dependencies";

export type TTemplateLinkedStoreFixture<TModel extends TAuthMethodConfig, TPatch> = {
  store: TAuthMethodStore<TModel> & TTemplateLinkedConfigStore<TPatch>;
  newIdentityId: () => Promise<string>;
  // A config's templateId must name a template that exists.
  newTemplateId: () => Promise<string>;
};

export type TTemplateLinkedModelFactory<TModel extends TAuthMethodConfig, TPatch> = {
  // A config linked to the template.
  createLinked: (identityId: string, templateId: string, policy: AccessTokenPolicy) => TModel;
  // A template edit, every value different from what createLinked writes.
  patch: TPatch;
};

const POLICY = AccessTokenPolicy.create({
  accessTokenTTL: 3600,
  accessTokenMaxTTL: 7200,
  accessTokenNumUsesLimit: 0,
  accessTokenPeriod: 0,
  accessTokenTrustedIps: []
});

const sorted = (ids: string[]) => [...ids].sort();

// The Kubernetes, OIDC and LDAP stores pass these on top of the auth method store contract.
export const describeTemplateLinkedConfigStoreContract = <TModel extends TAuthMethodConfig, TPatch extends object>(
  name: string,
  setup: () => Promise<TTemplateLinkedStoreFixture<TModel, TPatch>>,
  factory: TTemplateLinkedModelFactory<TModel, TPatch>
) => {
  // Two configs on the template, one more on it left out of the edit, and one on another template.
  const seed = async () => {
    const fixture = await setup();
    const templateId = await fixture.newTemplateId();
    const otherTemplateId = await fixture.newTemplateId();
    const link = async (linkedTemplateId: string) => {
      const config = factory.createLinked(await fixture.newIdentityId(), linkedTemplateId, POLICY);
      await fixture.store.insert(config);
      return config;
    };
    const [first, second, leftOut, other] = [
      await link(templateId),
      await link(templateId),
      await link(templateId),
      await link(otherTemplateId)
    ];
    return { ...fixture, templateId, otherTemplateId, first, second, leftOut, other };
  };

  const stored = async (store: TAuthMethodStore<TModel>, config: TModel) =>
    (await store.findByIdentityId(config.identityId))?.toJSON() as Record<string, unknown>;

  describe(`${name}`, () => {
    test("should copy a template edit into the named configs of the template and answer their identities", async () => {
      // Setup
      const { store, templateId, first, second } = await seed();

      // Action
      const written = await store.applyTemplateFields(
        { templateId, identityIds: [first.identityId, second.identityId] },
        factory.patch
      );

      // Assert
      expect(sorted(written)).toEqual(sorted([first.identityId, second.identityId]));
      expect(await stored(store, first)).toMatchObject({ ...factory.patch, templateId });
      expect(await stored(store, second)).toMatchObject({ ...factory.patch, templateId });
    });

    test("should refuse an edit of a config read before a template write reached it", async () => {
      // Setup
      const { store, templateId, first, second } = await seed();
      const readBeforeApply = (await store.findByIdentityId(first.identityId)) as TModel;
      const readBeforeUnlink = (await store.findByIdentityId(second.identityId)) as TModel;
      await store.applyTemplateFields({ templateId, identityIds: [first.identityId] }, factory.patch);
      await store.unlinkTemplate({ templateId, identityIds: [second.identityId] });

      // Action
      const [afterApply, afterUnlink] = await Promise.allSettled([
        store.update(readBeforeApply),
        store.update(readBeforeUnlink)
      ]);

      // Assert
      expect(afterApply).toMatchObject({ status: "rejected", reason: expect.any(StateConflictError) as unknown });
      expect(afterUnlink).toMatchObject({ status: "rejected", reason: expect.any(StateConflictError) as unknown });
      expect(await stored(store, first)).toMatchObject({ ...factory.patch, templateId });
      expect(await stored(store, second)).toMatchObject({ templateId: null });
    });

    test("should leave configs out of the edit and configs of another template unchanged", async () => {
      // Setup
      const { store, templateId, first, leftOut, other } = await seed();
      const before = await Promise.all([stored(store, leftOut), stored(store, other)]);

      // Action
      await store.applyTemplateFields({ templateId, identityIds: [first.identityId, other.identityId] }, factory.patch);

      // Assert
      const after = await Promise.all([stored(store, leftOut), stored(store, other)]);
      expect(after.map(({ updatedAt, ...rest }) => rest)).toEqual(before.map(({ updatedAt, ...rest }) => rest));
    });

    test("should write nothing for an empty identity list", async () => {
      // Setup
      const { store, templateId, first } = await seed();
      const before = await stored(store, first);

      // Action
      const written = await store.applyTemplateFields({ templateId, identityIds: [] }, factory.patch);

      // Assert
      expect(written).toEqual([]);
      expect(await stored(store, first)).toEqual(before);
    });

    test("should unlink every config of the template and keep the settings they copied", async () => {
      // Setup
      const { store, templateId, otherTemplateId, first, second, leftOut, other } = await seed();
      const { templateId: linkedTemplateId, updatedAt, version, ...settings } = await stored(store, first);

      // Action
      const unlinked = await store.unlinkTemplate({ templateId });

      // Assert
      expect(sorted(unlinked)).toEqual(sorted([first.identityId, second.identityId, leftOut.identityId]));
      expect(await stored(store, first)).toMatchObject({ ...settings, templateId: null });
      expect(await stored(store, other)).toMatchObject({ templateId: otherTemplateId });
    });

    test("should unlink only the identities named", async () => {
      // Setup
      const { store, templateId, first, second } = await seed();

      // Action
      const unlinked = await store.unlinkTemplate({ templateId, identityIds: [first.identityId] });

      // Assert
      expect(unlinked).toEqual([first.identityId]);
      expect(await stored(store, first)).toMatchObject({ templateId: null });
      expect(await stored(store, second)).toMatchObject({ templateId });
    });
  });
};
