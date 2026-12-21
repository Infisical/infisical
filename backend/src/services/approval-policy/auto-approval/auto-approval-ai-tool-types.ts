import { z } from "zod";

import { TAiToolResult } from "@app/domains/platform/ai/ce/module";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

export type TAiToolDeps = {
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "runWithPoolFailover">;
  signal?: AbortSignal;
};

// A read-only lookup an app connection offers to auto-approval AI checks
export type TAppConnectionAiTool<TConn, TInput extends z.AnyZodObject = z.AnyZodObject> = {
  description: string;
  inputSchema: TInput;
  run: (conn: TConn, input: z.infer<TInput>, deps: TAiToolDeps) => Promise<TAiToolResult>;
};

export const defineAiTool = <TConn, TInput extends z.AnyZodObject>(tool: TAppConnectionAiTool<TConn, TInput>) => tool;
