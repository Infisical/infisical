import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";

import { PkiInstallationLocationType, TListPkiInstallationsDTO } from "./pki-discovery-types";
import { pkiInstallationServiceFactory } from "./pki-installation-service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const actor = { org: { id: "org-1" } } as unknown as TListPkiInstallationsDTO["actor"];

// A read with no handle goes to the replica, which has not received the installation yet.
const setup = ({
  metadata = null,
  locationDetails = null,
  canRead = true,
  hasQueuedRescan = async () => false,
  queueInstallationRescan = async () => {}
}: {
  metadata?: { lastCheckedAt?: string } | null;
  locationDetails?: object | null;
  canRead?: boolean;
  hasQueuedRescan?: () => Promise<boolean>;
  queueInstallationRescan?: () => Promise<void>;
} = {}) => {
  const installation = {
    id: "installation-1",
    projectId: "project-1",
    name: "found",
    locationType: PkiInstallationLocationType.Keystore,
    locationDetails,
    metadata
  };
  const at = (tx?: unknown) => (tx === "primary" ? [installation] : []);
  const deleteById = vi.fn();
  const service = pkiInstallationServiceFactory({
    pkiCertificateInstallationDAL: {
      findByProjectId: async (_projectId: string, { tx }: { tx?: unknown }) => at(tx),
      countByProjectId: async (_projectId: string, { tx }: { tx?: unknown }) => at(tx).length,
      findByIdWithCertificates: async (_id: string, { tx }: { tx?: unknown } = {}) => at(tx)[0],
      findById: async (_id: string, tx?: unknown) => structuredClone(at(tx)[0]),
      updateById: async (_id: string, update: object) => ({ ...installation, ...update }),
      deleteById,
      primaryNode: () => "primary"
    },
    projectPermissionService: {
      getProjectPermission: async () => ({
        assert: () => {
          if (!canRead) throw new Error("You can't read this installation.");
        }
      })
    },
    connectionAccessService: {
      findById: async (id: string, options?: TReadOptions) =>
        options?.readFrom === ReadFrom.Primary ? { id, name: "web-01", orgId: "org-1" } : undefined
    },
    kmsDataKeyService: {
      createCipherPairWithDataKey: async () => ({ encryptor: () => ({ cipherTextBlob: Buffer.from("encrypted") }) })
    },
    hasQueuedRescan,
    queueInstallationRescan
  } as unknown as Parameters<typeof pkiInstallationServiceFactory>[0]);
  const list = async (filter: Partial<TListPkiInstallationsDTO>) => {
    const { installations, totalCount } = await service.listInstallations({
      projectId: "project-1",
      actor,
      ...filter
    } as TListPkiInstallationsDTO);
    return { ids: installations.map(({ id }) => id), totalCount };
  };
  return { service, list, deleteById };
};

describe("an installation a scan or rescan just wrote, while the replica is behind", () => {
  test.each([
    ["the project's list", {}],
    ["its job's list", { discoveryId: "job-1" }],
    ["a certificate's list", { certificateId: "certificate-1" }]
  ])("is on %s, which the page reads once when the scan ends", async (_case, filter) => {
    expect(await setup().list(filter)).toEqual({ ids: ["installation-1"], totalCount: 1 });
  });

  test("shows its connection on its own page", async () => {
    const { service } = setup({ locationDetails: { connectionId: "connection-1" } });

    expect(await service.getInstallation({ installationId: "installation-1", actor })).toMatchObject({
      connection: { id: "connection-1", name: "web-01" }
    });
  });

  test("opens, renames and deletes from the job's page", async () => {
    const { service, deleteById } = setup();
    const target = { installationId: "installation-1", actor };

    await expect(service.getInstallation(target)).resolves.toMatchObject({ name: "found" });
    await expect(service.updateInstallation({ ...target, name: "renamed" })).resolves.toMatchObject({
      name: "renamed"
    });
    await service.deleteInstallation(target);
    expect(deleteById).toHaveBeenCalledWith("installation-1");
  });
});

describe("the rescan state of an installation", () => {
  const target = { installationId: "installation-1", actor };

  test.each([
    ["in flight while a rescan is queued", async () => true, true],
    ["done once none is", async () => false, false],
    [
      "in flight when the queue can't be read, never done",
      async () => {
        throw new Error("Redis connection lost");
      },
      true
    ]
  ])("is %s", async (_case, hasQueuedRescan, isRescanInFlight) => {
    await expect(setup({ hasQueuedRescan }).service.getRescanState(target)).resolves.toEqual({
      isRescanInFlight,
      lastCheckedAt: null
    });
  });

  test("comes with the check a rescan saved right before it left the queue", async () => {
    const metadata = { lastCheckedAt: "2026-12-22T10:00:00.000Z" };
    const { service } = setup({
      metadata,
      hasQueuedRescan: async () => {
        metadata.lastCheckedAt = "2026-12-22T11:00:00.000Z";
        return false;
      }
    });

    await expect(service.getRescanState(target)).resolves.toEqual({
      isRescanInFlight: false,
      lastCheckedAt: "2026-12-22T11:00:00.000Z"
    });
  });

  test("is in flight from the moment the password save responds", async () => {
    let isQueued = false;
    const { service } = setup({
      hasQueuedRescan: async () => isQueued,
      queueInstallationRescan: async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
        isQueued = true;
      }
    });

    await expect(service.updateInstallation({ ...target, keystorePassword: "secret" })).resolves.toMatchObject({
      isRescanQueued: true
    });
    await expect(service.getRescanState(target)).resolves.toMatchObject({ isRescanInFlight: true });
  });

  test("a saved password whose rescan couldn't be queued is reported as saved, with no rescan to wait for", async () => {
    const { service } = setup({
      queueInstallationRescan: async () => {
        throw new Error("Redis connection lost");
      }
    });

    await expect(service.updateInstallation({ ...target, keystorePassword: "secret" })).resolves.toMatchObject({
      hasKeystorePassword: true,
      isRescanQueued: false
    });
  });

  test("needs the permission that reading the installation needs", async () => {
    await expect(setup({ canRead: false }).service.getRescanState(target)).rejects.toThrow(
      "You can't read this installation."
    );
  });
});
