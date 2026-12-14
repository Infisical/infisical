import { ProjectType } from "@app/db/schemas";

import { AppConnectionProvider } from "./app-connection-enums";

export type TProductConnectionProviders = Partial<Record<ProjectType, readonly AppConnectionProvider[]>>;

const BUILT_IN_PROVIDERS: TProductConnectionProviders = {
  [ProjectType.CertificateManager]: [
    AppConnectionProvider.AWS,
    AppConnectionProvider.GCP,
    AppConnectionProvider.Cloudflare,
    AppConnectionProvider.AzureADCS,
    AppConnectionProvider.ADCS,
    AppConnectionProvider.AzureKeyVault,
    AppConnectionProvider.Chef,
    AppConnectionProvider.DNSMadeEasy,
    AppConnectionProvider.UltraDNS,
    AppConnectionProvider.AzureDNS,
    AppConnectionProvider.PowerDns,
    AppConnectionProvider.Rfc2136,
    AppConnectionProvider.Venafi,
    AppConnectionProvider.VenafiTpp,
    AppConnectionProvider.NetScaler,
    AppConnectionProvider.PaloAltoNetworks,
    AppConnectionProvider.KempLoadMaster,
    AppConnectionProvider.Imperva,
    AppConnectionProvider.DigiCert,
    AppConnectionProvider.F5BigIp,
    AppConnectionProvider.GoDaddy,
    AppConnectionProvider.ZeroSSL,
    AppConnectionProvider.SSH,
    AppConnectionProvider.WinRM,
    AppConnectionProvider.LDAP,
    AppConnectionProvider.NutanixPrismCentral,
    AppConnectionProvider.MicrosoftIntune,
    AppConnectionProvider.Kubernetes
  ],
  [ProjectType.KMS]: [],
  [ProjectType.PAM]: [
    AppConnectionProvider.Jira,
    AppConnectionProvider.IncidentIo,
    AppConnectionProvider.SentinelOne,
    AppConnectionProvider.Linear
  ],
  [ProjectType.AgentVault]: [AppConnectionProvider.AWS]
};

// Products whose allowed providers are also enforced on create. Other products only use them to filter the picker.
// Add a product only once nothing creates other connection types in it through the API.
const PRODUCTS_ENFORCED_ON_CREATE: readonly ProjectType[] = [ProjectType.AgentVault];

/**
 * Which providers each product can use. A product that integrates with connections declares its providers when
 * the domain is wired, so this domain never imports a product. A product with no entry allows every provider.
 */
export class ProductConnectionCatalog {
  private constructor(
    private readonly providersByProduct: ReadonlyMap<ProjectType, ReadonlySet<AppConnectionProvider>>
  ) {}

  static create(declaredProviders: TProductConnectionProviders = {}) {
    const providersByProduct = new Map<ProjectType, ReadonlySet<AppConnectionProvider>>();
    Object.entries({ ...BUILT_IN_PROVIDERS, ...declaredProviders }).forEach(([projectType, providers]) => {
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
