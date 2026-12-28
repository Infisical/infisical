import { DiscriminativePick } from "@app/lib/types";

import { TSqlConnectionInput } from "../../app-connection-types";

export type TSqlConnectionConfig = DiscriminativePick<
  TSqlConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & {
  orgId: string;
};
