import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

// KMS projects use no app connections.
export const KMS_CONNECTION_PROVIDERS: readonly AppConnectionProvider[] = [];
