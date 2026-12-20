import type { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import type { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";

import { AnthropicModelClient } from "./clients/anthropic/client";
import { AiService, TAiService } from "./services/ai/service";
import { TAiModelClient } from "./services/dependencies";
import { OrgAiConfigService, TOrgAiConfigService } from "./services/org-ai-config/service";

export type { TOrgAiConfigRecord } from "./models/org-ai-config";
export { UntrustedData } from "./models/untrusted-data";
export { registerOrgAiConfigRouter } from "./router/org-ai-config-router";
export type { TOrgAiConfigRouterDeps } from "./router/types";
export type {
  TAiJudgeResult,
  TAiJudgeToolCall,
  TAiRequestContext,
  TAiService,
  TAiStructuredOutputTool,
  TAiTool,
  TAiToolResult
} from "./services/ai/service";
export { failedAiJudgeResult } from "./services/ai/ai-judge";
export { toAiToolInputSchema } from "./services/ai/structured-output";
export type { TOrgAiConfigService } from "./services/org-ai-config/service";

export type TAiDeps = {
  orgPermissionService: TOrgPermissionService;
  organizationsService: TOrganizationsService;
  connectionAccessService: TConnectionAccessService;
  // Tests pass a fake; the server uses Anthropic.
  aiModelClient?: TAiModelClient;
};

// The org's AI model (one Anthropic connection and a model ID, stored on the org row through Organizations) and the
// calls every AI feature makes to it: the auto-approval judge and structured answers. Callers build the tools the
// judge may use. Depends on Organizations (permissions, the org row) and App Connections (the Anthropic connection).
export class AiModule {
  readonly orgAiConfigService: TOrgAiConfigService;

  readonly aiService: TAiService;

  constructor(deps: TAiDeps) {
    const { orgPermissionService, organizationsService, connectionAccessService } = deps;
    const aiModelClient = deps.aiModelClient ?? new AnthropicModelClient();

    this.orgAiConfigService = new OrgAiConfigService(
      orgPermissionService,
      organizationsService,
      connectionAccessService,
      aiModelClient
    );
    this.aiService = new AiService(organizationsService, connectionAccessService, aiModelClient);
  }
}
