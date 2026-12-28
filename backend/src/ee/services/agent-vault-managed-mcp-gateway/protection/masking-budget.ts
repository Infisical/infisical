import { TKeyStoreFactory } from "@app/keystore/keystore";
import { createThrottledRedisErrorLogger } from "@app/lib/config/redis";

import { MCP_LIMITS } from "./limits";

type TBudgetKeyStore = Pick<TKeyStoreFactory, "getItem" | "incrementByWithFixedExpiry">;

export const mcpMaskingBudgetKey = (rootOrgId: string) => `agent-vault-mcp-masking-ms:${rootOrgId}`;

// Masking takes CPU every org on the pod shares, so its measured time is charged to the root org in 60 second fixed
// windows. Checked before the upstream call, so an org over its budget gets the busy answer before anything runs.
// A fairness limit between tenants: an instance without the rate limiter (anything but Infisical Cloud) has no budget.
export const mcpMaskingBudgetFactory = (keyStore: TBudgetKeyStore, { enforce }: { enforce: boolean }) => {
  const redisErrorLogger = createThrottledRedisErrorLogger(
    "agent-vault-mcp-masking-budget",
    "Managed MCP gateway masking budget error"
  );
  const logRedisError = (error: unknown) =>
    redisErrorLogger.log(error instanceof Error ? error : new Error(String(error)));
  const limitFor = (isFreeTier: boolean) =>
    isFreeTier ? MCP_LIMITS.freeTierMaskingBudgetMsPerMinute : MCP_LIMITS.maskingBudgetMsPerMinute;

  const hasRoom = async (rootOrgId: string, isFreeTier: boolean) => {
    if (!enforce) return true;
    try {
      const spent = Number((await keyStore.getItem(mcpMaskingBudgetKey(rootOrgId))) ?? 0);
      return spent < limitFor(isFreeTier);
    } catch (error) {
      logRedisError(error);
      return false;
    }
  };

  const charge = (rootOrgId: string, elapsedMs: number) => {
    const ms = Math.ceil(elapsedMs);
    if (!enforce || ms <= 0) return;
    void keyStore
      .incrementByWithFixedExpiry(mcpMaskingBudgetKey(rootOrgId), ms, MCP_LIMITS.rateWindowSeconds)
      .catch(logRedisError);
  };

  return { hasRoom, charge };
};

export type TMcpMaskingBudget = ReturnType<typeof mcpMaskingBudgetFactory>;
