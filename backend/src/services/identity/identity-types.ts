import { IPType } from "@app/lib/ip";
import { TActorInput } from "@app/lib/types";

export type TDeleteIdentityDTO = {
  id: string;
  isActorSuperAdmin?: boolean;
} & TActorInput;

export interface TIdentityTrustedIp {
  ipAddress: string;
  type: IPType;
  prefix: number;
}
