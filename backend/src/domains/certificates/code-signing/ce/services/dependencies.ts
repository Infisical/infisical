import { TReadOptions } from "@app/domains/lib/data-access";

export type TCodeSigningInstanceCounts = {
  pkiSigners: number;
};

export type TCodeSigningInstanceCountStore = {
  getInstanceCounts(options?: TReadOptions): Promise<TCodeSigningInstanceCounts>;
};
