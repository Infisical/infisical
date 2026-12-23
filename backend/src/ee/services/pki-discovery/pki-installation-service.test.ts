import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";

import { TListPkiInstallationsDTO } from "./pki-discovery-types";
import { pkiInstallationServiceFactory } from "./pki-installation-service";

const actor = { org: { id: "org-1" } } as unknown as TListPkiInstallationsDTO["actor"];

// A read with no handle goes to the replica, which has not received the installation yet.
const setup = ({
  metadata = null,
  locationDetails = null,
  canRead = true
}: { metadata?: object | null; locationDetails?: object | null; canRead?: boolean } = {}) => {
  const installation = { id: "installation-1", projectId: "project-1", name: "found", locationDetails, metadata };
  const at = (tx?: unknown) => (tx === "primary" ? [installation] : []);
  const deleteById = vi.fn();
  const service = pkiInstallationServiceFactory({
    pkiCertificateInstallationDAL: {
      findByProjectId: async (_projectId: string, { tx }: { tx?: unknown }) => at(tx),
      countByProjectId: async (_projectId: string, { tx }: { tx?: unknown }) => at(tx).length,
      findByIdWithCertificates: async (_id: string, { tx }: { tx?: unknown } = {}) => at(tx)[0],
      findById: async (_id: string, tx?: unknown) => at(tx)[0],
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
    }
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
    ["was checked", { lastCheckedAt: "2026-12-22T10:00:00.000Z" }, "2026-12-22T10:00:00.000Z"],
    ["was never checked", {}, null],
    ["has no metadata", null, null]
  ])("says when one that %s was last checked, from the primary", async (_case, metadata, lastCheckedAt) => {
    await expect(setup({ metadata }).service.getRescanState(target)).resolves.toEqual({ lastCheckedAt });
  });

  test("needs the permission that reading the installation needs", async () => {
    await expect(setup({ canRead: false }).service.getRescanState(target)).rejects.toThrow(
      "You can't read this installation."
    );
  });
});
