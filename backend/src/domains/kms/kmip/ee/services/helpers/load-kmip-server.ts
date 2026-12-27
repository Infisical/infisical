import { EntityNotFoundError } from "@app/domains/lib/errors";

import { KmipServer } from "../../models/kmip-server";
import { TKmipServerStore } from "../dependencies";

export const loadKmipServer = async (
  kmipServerStore: TKmipServerStore,
  { id, orgId }: { id: string; orgId: string }
): Promise<KmipServer> => {
  const kmipServer = await kmipServerStore.findInOrg({ id, orgId });
  if (!kmipServer) throw new EntityNotFoundError({ message: `KMIP server ${id} not found` });
  return kmipServer;
};
