import type { FilterBarFilter } from "@infisical/cipher/patterns/filter-bar";

import { PQC_KEY_ALGORITHMS } from "@app/hooks/api/certificates/constants";

export const VIEW_ALGORITHM_FILTERS: Partial<Record<string, FilterBarFilter>> = {
  "system-pqc": { field: "keyAlgorithm", values: [...PQC_KEY_ALGORITHMS] },
  "system-non-pqc": { field: "excludeKeyAlgorithm", values: [...PQC_KEY_ALGORITHMS] }
};
