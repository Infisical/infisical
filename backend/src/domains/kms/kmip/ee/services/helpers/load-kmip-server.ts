import type { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";

import { KmipServer } from "../../models/kmip-server";
import { TKmipServerStore } from "../dependencies";

export const loadKmipServer = async (
  kmipServerStore: TKmipServerStore,
  { id, orgId }: { id: string; orgId: string },
  options?: TReadOptions
): Promise<KmipServer> => {
  const kmipServer = await kmipServerStore.findInOrg({ id, orgId }, options);
  if (!kmipServer) throw new EntityNotFoundError({ message: `KMIP server ${id} not found` });
  return kmipServer;
};
