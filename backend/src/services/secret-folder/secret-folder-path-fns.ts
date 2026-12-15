import { groupBy } from "@app/lib/fn";

import { TSecretFolderDALFactory } from "./secret-folder-dal";

// Maps each folder id to its secret path. Reads from the primary because the path decides what a permission check
// allows: a replica that has not seen a new folder would otherwise leave it unresolved. A folder whose path cannot
// be resolved is left out of the map.
export const resolveSecretPaths = async (
  folderDAL: Pick<TSecretFolderDALFactory, "findSecretPathByFolderIds">,
  rows: { projectId: string; folderId: string }[],
  opts: { includePendingDeletion?: boolean } = {}
): Promise<Map<string, string>> => {
  const paths = new Map<string, string>();
  for (const [projectId, projectRows] of Object.entries(groupBy(rows, (row) => row.projectId))) {
    // eslint-disable-next-line no-await-in-loop -- an alert event names resources of one project, so this runs once
    const folders = await folderDAL.findSecretPathByFolderIds(
      projectId,
      projectRows.map((row) => row.folderId),
      undefined,
      { readFromPrimary: true, ...opts }
    );
    folders.forEach((folder) => {
      if (folder?.path) paths.set(folder.id, folder.path);
    });
  }
  return paths;
};
