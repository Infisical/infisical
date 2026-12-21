import { TListPkiInstallationsDTO } from "./pki-discovery-types";
import { pkiInstallationServiceFactory } from "./pki-installation-service";

const actor = { org: { id: "org-1" } } as unknown as TListPkiInstallationsDTO["actor"];

// A read with no handle goes to the replica, which has not received the installation yet.
const setup = () => {
  const installation = { id: "installation-1", projectId: "project-1", name: "found", locationDetails: null };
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
    projectPermissionService: { getProjectPermission: async () => ({ assert: () => {} }) }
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

describe("an installation a scan just wrote, while the replica is behind", () => {
  test("is on its job's page, which stops refetching once the scan is done", async () => {
    expect(await setup().list({ discoveryId: "job-1" })).toEqual({ ids: ["installation-1"], totalCount: 1 });
  });

  test("reaches the project-wide list and a certificate's list with the replica", async () => {
    const { list } = setup();

    expect(await list({})).toEqual({ ids: [], totalCount: 0 });
    expect(await list({ certificateId: "certificate-1" })).toEqual({ ids: [], totalCount: 0 });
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
