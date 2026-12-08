import { isOrgScopedProduct } from "@app/helpers/project";
import type { ProjectType } from "@app/hooks/api/projects/types";

import { productOf } from "../../shell/navigation";

export const scopeOf = (type: ProjectType) =>
  isOrgScopedProduct(type) ? productOf(type).label : "this project";

export type Scope = { projectId: string; projectType: ProjectType };
