import { describe, expect, test } from "vitest";

import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultOauthStatus,
  AgentVaultServiceType
} from "@app/hooks/api/agentVault/enums";
import type { TAgentVaultService } from "@app/hooks/api/agentVault/types";

import { HomeStep, HomeStepState, homeSetupOf, ProxyState, proxyStateOf } from "./home-setup";

const service = (overrides: Record<string, unknown> = {}) =>
  ({
    id: "s1",
    name: "linear",
    type: AgentVaultServiceType.Mcp,
    transport: AgentVaultMcpTransport.StreamableHttp,
    credential: { type: AgentVaultCredentialType.Bearer },
    ...overrides
  }) as unknown as TAgentVaultService;

const unsigned = service({ personalValues: { isConfigured: false, fields: [] } });
const brokenShared = service({
  credential: {
    type: AgentVaultCredentialType.OAuth,
    status: AgentVaultOauthStatus.NeedsReauthorization
  }
});

const stepsOf = (services: TAgentVaultService[], canAddServices: boolean, hasSkills = false) =>
  homeSetupOf({ services, hasSkills, canAddServices }).steps.map(({ step, state }) => [
    step,
    state
  ]);

describe("homeSetupOf", () => {
  test("an admin of a new project adds a service before connecting an agent", () => {
    expect(stepsOf([], true)).toEqual([
      [HomeStep.AddService, HomeStepState.Open],
      [HomeStep.ConnectAgent, HomeStepState.Later]
    ]);
  });

  test("a member with nothing granted has no step to take", () => {
    expect(stepsOf([], false)).toEqual([]);
  });

  test("a member whose services are ready only connects an agent", () => {
    expect(stepsOf([service()], false)).toEqual([[HomeStep.ConnectAgent, HomeStepState.Open]]);
  });

  test("connecting an agent waits until one service is usable", () => {
    expect(stepsOf([unsigned], false)).toEqual([
      [HomeStep.SignIn, HomeStepState.Open],
      [HomeStep.ConnectAgent, HomeStepState.Later]
    ]);
    expect(stepsOf([unsigned, service()], false)).toEqual([
      [HomeStep.SignIn, HomeStepState.Open],
      [HomeStep.ConnectAgent, HomeStepState.Open]
    ]);
  });

  test("skills are enough to connect an agent when there is no account to connect first", () => {
    expect(stepsOf([], true, true)).toEqual([
      [HomeStep.AddService, HomeStepState.Open],
      [HomeStep.ConnectAgent, HomeStepState.Open]
    ]);
    expect(stepsOf([brokenShared], false, true)).toEqual([
      [HomeStep.ConnectAgent, HomeStepState.Open]
    ]);
    expect(stepsOf([unsigned], false, true)).toEqual([
      [HomeStep.SignIn, HomeStepState.Open],
      [HomeStep.ConnectAgent, HomeStepState.Later]
    ]);
  });

  test("a broken shared sign-in is a step only for whoever can fix it", () => {
    expect(stepsOf([brokenShared], false)).toEqual([[HomeStep.ConnectAgent, HomeStepState.Later]]);
    expect(stepsOf([brokenShared], true)).toEqual([
      [HomeStep.AddService, HomeStepState.Done],
      [HomeStep.SignIn, HomeStepState.Open],
      [HomeStep.ConnectAgent, HomeStepState.Later]
    ]);
  });

  test("a broken shared sign-in is kept apart from the caller's own", () => {
    const setup = homeSetupOf({
      services: [brokenShared, unsigned],
      hasSkills: false,
      canAddServices: true
    });
    expect(setup.toSignIn).toEqual([unsigned]);
    expect(setup.unavailable).toEqual([brokenShared]);
  });

  test("an MCP service over streamable HTTP or a database left available through MCP gateways counts as usable by apps", () => {
    const hasAppService = (entry: TAgentVaultService) =>
      homeSetupOf({ services: [entry], hasSkills: false, canAddServices: true }).hasAppService;
    expect(hasAppService(service())).toBe(true);
    expect(hasAppService(service({ transport: AgentVaultMcpTransport.Sse }))).toBe(false);
    expect(hasAppService(service({ type: AgentVaultServiceType.Http }))).toBe(false);
    expect(
      hasAppService(
        service({ type: AgentVaultServiceType.Postgres, availableThroughMcpGateways: true })
      )
    ).toBe(true);
    expect(
      hasAppService(
        service({ type: AgentVaultServiceType.Cockroachdb, availableThroughMcpGateways: false })
      )
    ).toBe(false);
    expect(hasAppService(service({ type: AgentVaultServiceType.Mysql }))).toBe(false);
  });
});

describe("proxyStateOf", () => {
  const seen = "2026-01-01T00:00:00.000Z";

  test("a proxy that stopped checking in no longer counts as running", () => {
    expect(proxyStateOf([{ heartbeat: seen, isHealthy: false }])).toBe(ProxyState.Unreachable);
    expect(proxyStateOf([{ heartbeat: null, isHealthy: false }])).toBe(ProxyState.NotStarted);
  });

  test("one healthy proxy is enough", () => {
    expect(
      proxyStateOf([
        { heartbeat: seen, isHealthy: false },
        { heartbeat: seen, isHealthy: true }
      ])
    ).toBe(ProxyState.Healthy);
  });

  test("no proxies is not the same as proxies the caller can't read", () => {
    expect(proxyStateOf([])).toBe(ProxyState.None);
    expect(proxyStateOf(undefined)).toBe(ProxyState.Unknown);
  });
});
