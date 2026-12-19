import { TCertificateRequestStore } from "../services/dependencies";

type TCertificateRequestStoreFixture = {
  store: TCertificateRequestStore;
  newCertificateId: () => Promise<string>;
  // A request for the certificate, or one that issued none for null.
  addRequest: (certificateId: string | null) => Promise<string>;
};

export const describeCertificateRequestStoreContract = (
  name: string,
  setup: () => Promise<TCertificateRequestStoreFixture>
) => {
  describe(`${name}: listIdsByCertificateIds`, () => {
    test("should return the requests of the certificates and no others", async () => {
      // Setup
      const { store, newCertificateId, addRequest } = await setup();
      const [first, second, other] = [await newCertificateId(), await newCertificateId(), await newCertificateId()];
      const forFirst = await addRequest(first);
      const forSecond = await addRequest(second);
      await addRequest(other);
      await addRequest(null);

      // Action
      const ids = await store.listIdsByCertificateIds([first, second]);

      // Assert
      expect(ids.sort()).toEqual([forFirst, forSecond].sort());
    });

    test("should return nothing for no certificates", async () => {
      // Setup
      const { store, addRequest } = await setup();
      await addRequest(null);

      // Action
      const ids = await store.listIdsByCertificateIds([]);

      // Assert
      expect(ids).toEqual([]);
    });
  });
};
