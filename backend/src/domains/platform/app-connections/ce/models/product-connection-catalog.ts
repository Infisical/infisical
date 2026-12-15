import { ProjectType } from "@app/db/schemas";

import { AppConnectionProvider } from "./app-connection-enums";

export type TProductConnectionProviders = Partial<Record<ProjectType, readonly AppConnectionProvider[]>>;

// Enforced on create too, the rest only filter the picker. Only add a product once nothing creates other
// connection types in it through the API.
const PRODUCTS_ENFORCED_ON_CREATE: readonly ProjectType[] = [ProjectType.AgentVault];

/** Products declare their providers at wiring time so this domain never imports them. No entry = any provider. */
export class ProductConnectionCatalog {
  private constructor(
    private readonly providersByProduct: ReadonlyMap<ProjectType, ReadonlySet<AppConnectionProvider>>
  ) {}

  static create(declaredProviders: TProductConnectionProviders = {}) {
    const providersByProduct = new Map<ProjectType, ReadonlySet<AppConnectionProvider>>();
    Object.entries(declaredProviders).forEach(([projectType, providers]) => {
      providersByProduct.set(projectType as ProjectType, new Set(providers));
    });
    return new ProductConnectionCatalog(providersByProduct);
  }

  allows(provider: AppConnectionProvider, projectType?: ProjectType) {
    if (!projectType) return true;
    const providers = this.providersByProduct.get(projectType);
    return providers ? providers.has(provider) : true;
  }

  refusesOnCreate(provider: AppConnectionProvider, projectType: ProjectType) {
    return PRODUCTS_ENFORCED_ON_CREATE.includes(projectType) && !this.allows(provider, projectType);
  }
}
