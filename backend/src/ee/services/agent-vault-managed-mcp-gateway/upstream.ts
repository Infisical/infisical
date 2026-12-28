import { TResolvedService } from "../agent-vault-proxy/agent-vault-proxy-types";
import {
  eraShapedFailure,
  learnsLegacy,
  learnsModern,
  sendUpstream,
  serverUrlOf,
  TMcpCallContext,
  TMcpExchange,
  TMcpOutbound
} from "./exchange";
import {
  MCP_CLIENT_NAME,
  MCP_DEFAULT_LEGACY_VERSION,
  MCP_ERA_LEGACY,
  MCP_ERA_MODERN,
  MCP_MANAGED_VERSION,
  MCP_META_CLIENT_CAPABILITIES,
  MCP_META_CLIENT_INFO,
  MCP_META_PROTOCOL_VERSION,
  MCP_METHOD_TOOLS_CALL,
  MCP_MODERN_VERSION,
  strictObject
} from "./jsonrpc";
import { MCP_LIMITS } from "./protection";
import { TMcpVersionMemo } from "./version-memo";

const MCP_META_PARAM = "_meta";

type TRequestOptions = { limit: number; onProgress?: (rawParams: string) => void; signal?: AbortSignal };

// The modern request carries its version, the client and its (empty) capabilities in _meta, as the 2026-07-28
// transport asks; any _meta the request already had is kept.
const withModernMeta = (params: Record<string, string> | null) => {
  const meta = new Map<string, string>();
  const existing = params?.[MCP_META_PARAM] ? strictObject(params[MCP_META_PARAM]) : null;
  existing?.forEach((value, key) => meta.set(key, value));
  meta.set(MCP_META_PROTOCOL_VERSION, JSON.stringify(MCP_MODERN_VERSION));
  meta.set(MCP_META_CLIENT_INFO, JSON.stringify({ name: MCP_CLIENT_NAME, version: MCP_MANAGED_VERSION }));
  meta.set(MCP_META_CLIENT_CAPABILITIES, "{}");
  const rawMeta = `{${[...meta].map(([key, value]) => `${JSON.stringify(key)}:${value}`).join(",")}}`;
  return { ...(params ?? {}), [MCP_META_PARAM]: rawMeta };
};

// Sends a message in whichever protocol version the server speaks: 2026-07-28 first, then 2025 without a session
// (no initialize), remembering per service which one worked. Uses the CLI's eraShapedFailure for both the fallback and
// forgetting a remembered version, so a tool that answers its own call with a 400 never changes anything.
export const requestUpstream = async (
  ctx: TMcpCallContext,
  memo: TMcpVersionMemo,
  svc: TResolvedService,
  msg: Omit<TMcpOutbound, "era" | "version">,
  options: TRequestOptions
): Promise<TMcpExchange> => {
  const serverUrl = serverUrlOf(svc);
  const remembered = await memo.get(svc.id, serverUrl);
  const rememberedModern = remembered === MCP_MODERN_VERSION;
  const rememberedLegacy = remembered !== null && !rememberedModern;

  if (!rememberedLegacy) {
    // A tool call is never cut short to probe: the call itself is the work.
    const probing = remembered === null && msg.method !== MCP_METHOD_TOOLS_CALL;
    const signal = probing
      ? AbortSignal.any([AbortSignal.timeout(MCP_LIMITS.probeTimeoutMs), ...(options.signal ? [options.signal] : [])])
      : options.signal;
    const x = await sendUpstream(
      ctx,
      svc,
      { ...msg, era: MCP_ERA_MODERN, params: withModernMeta(msg.params) },
      { ...options, signal }
    );
    if (learnsModern(x)) {
      if (remembered === null) await memo.learn(svc.id, serverUrl, MCP_MODERN_VERSION);
      return x;
    }
    if (rememberedModern) {
      // A server known to speak 2026 isn't moved to 2025 within a call, but the next call learns again: the vendor may
      // have rolled back, or moved to 2026 only.
      if (eraShapedFailure(x)) await memo.forget(svc.id);
      return x;
    }
    if (!eraShapedFailure(x)) return x;
  }

  // No MCP-Protocol-Version header: a server reads its absence as 2025-03-26, which every 2025 server accepts, while a
  // version newer than the server knows is refused with a 400 on every call.
  const x = await sendUpstream(ctx, svc, { ...msg, era: MCP_ERA_LEGACY }, options);
  if (rememberedLegacy) {
    if (eraShapedFailure(x)) await memo.forget(svc.id);
  } else if (learnsLegacy(x)) {
    await memo.learn(svc.id, serverUrl, MCP_DEFAULT_LEGACY_VERSION);
  }
  return x;
};
