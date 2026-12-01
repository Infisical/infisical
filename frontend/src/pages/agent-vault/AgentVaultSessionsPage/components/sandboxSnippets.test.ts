import { describe, expect, it } from "vitest";

import {
  resolveScriptLanguage,
  sandboxScripts,
  ScriptLanguage,
  scriptLanguagesFor,
  ScriptProvider
} from "./sandboxSnippets";

const values = {
  siteUrl: "https://infisical.example.com",
  projectId: "project-123",
  accessBundle: "ci-agents"
};

describe("scriptLanguagesFor", () => {
  it("offers Bash only where the guide has a Bash version", () => {
    expect(scriptLanguagesFor(ScriptProvider.AwsNitro)).toEqual([
      ScriptLanguage.Bash,
      ScriptLanguage.TypeScript,
      ScriptLanguage.Python
    ]);
    expect(scriptLanguagesFor(ScriptProvider.Modal)).toEqual([
      ScriptLanguage.TypeScript,
      ScriptLanguage.Python,
      ScriptLanguage.Go
    ]);
  });

  it("offers no switch for a provider with one set of shell scripts", () => {
    expect(scriptLanguagesFor(ScriptProvider.Kubernetes)).toEqual([]);
  });
});

describe("resolveScriptLanguage", () => {
  it("keeps a language the provider has", () => {
    expect(resolveScriptLanguage(ScriptProvider.AwsNitro, ScriptLanguage.Bash)).toBe(
      ScriptLanguage.Bash
    );
  });

  it("falls back to TypeScript when the provider has no Bash version", () => {
    expect(resolveScriptLanguage(ScriptProvider.Modal, ScriptLanguage.Bash)).toBe(
      ScriptLanguage.TypeScript
    );
  });
});

describe("sandboxScripts for AWS Nitro Sandboxes", () => {
  it.each([
    [ScriptLanguage.Bash, "run-agent.sh"],
    [ScriptLanguage.TypeScript, "run-agent.mts"],
    [ScriptLanguage.Python, "run_agent.py"]
  ])("starts the %s files with its orchestrator, %s", (language, orchestrator) => {
    const scripts = sandboxScripts(ScriptProvider.AwsNitro, language, values);

    expect(scripts.map((script) => script.fileName)).toEqual([
      orchestrator,
      "enable-network-policy.yaml",
      "agents-nodeclass.sh",
      "agents-nodepool.yaml",
      "agent-vault-proxy.yaml",
      "agents-namespace.yaml",
      "agent-orchestrator-role.yaml",
      "Dockerfile",
      "agent-pod.yaml"
    ]);
    const [{ code }] = scripts;
    expect(code).toContain("project-123");
    expect(code).toContain("ci-agents");
    expect(code).toContain("https://infisical.example.com");
    expect(code).not.toContain("<project-id>");
  });
});
