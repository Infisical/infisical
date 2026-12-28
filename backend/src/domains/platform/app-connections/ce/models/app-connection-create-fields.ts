import { TCreateAppConnectionCredentialRotationSchema } from "./credential-rotation/app-connection-credential-rotation-types";

// The fields every provider's create request shares; the router's create schemas decide which a provider accepts.
export type TAppConnectionCreateFields = {
  name: string;
  description?: string | null;
  projectId?: string;
  isPlatformManagedCredentials?: boolean;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  isAutoRotationEnabled?: boolean;
  rotation?: TCreateAppConnectionCredentialRotationSchema | null;
};
