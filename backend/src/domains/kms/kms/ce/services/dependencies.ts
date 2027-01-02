import { TReadOptions } from "@app/domains/lib/data-access";

export type TKmsInstanceCounts = {
  kmipClients: number;
};

export type TKmsInstanceCountStore = {
  getInstanceCounts(options?: TReadOptions): Promise<TKmsInstanceCounts>;
};
