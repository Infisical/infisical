import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";
import { toAiToolInputSchema } from "@app/services/ai/ai-structured-output-fns";
import { TAiTool, TAiToolDeps, TAppConnectionAiTool } from "@app/services/ai/ai-types";

import { AppConnectionProvider } from "../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../models/app-connection-maps";
import { TAppConnection } from "../models/app-connection-types";
import { JIRA_AI_TOOLS } from "./jira/jira-ai-tools";
import { LINEAR_AI_TOOLS } from "./linear/linear-ai-tools";

// Apps listed here can be added as context to any AI feature
export const APP_CONNECTION_AI_TOOLS: Partial<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Record<AppConnectionProvider, Record<string, TAppConnectionAiTool<any, any>>>
> = {
  [AppConnectionProvider.Jira]: JIRA_AI_TOOLS,
  [AppConnectionProvider.Linear]: LINEAR_AI_TOOLS
};

export const AI_CONTEXT_APPS = Object.keys(APP_CONNECTION_AI_TOOLS) as AppConnectionProvider[];

export const listAppConnectionAiTools = (app: string) =>
  Object.entries(APP_CONNECTION_AI_TOOLS[app as AppConnectionProvider] ?? {}).map(([name, tool]) => ({
    name,
    description: tool.description
  }));

export const buildAppConnectionAiTools = (
  connections: TAppConnection[],
  deps: Omit<TAiToolDeps, "signal">
): TAiTool[] => {
  const countByApp = new Map<string, number>();

  return connections.flatMap((connection) => {
    const tools = APP_CONNECTION_AI_TOOLS[connection.app] as
      | Record<string, TAppConnectionAiTool<TAppConnection>>
      | undefined;
    if (!tools) return [];

    const count = (countByApp.get(connection.app) ?? 0) + 1;
    countByApp.set(connection.app, count);
    const prefix = count === 1 ? connection.app : `${connection.app}${count}`;
    const appName = APP_CONNECTION_NAME_MAP[connection.app];

    return Object.entries(tools).map(([toolName, tool]) => ({
      name: `${prefix}_${toolName}`,
      description: `${tool.description} Reads from the ${appName} connection '${connection.name}'.`,
      inputSchema: toAiToolInputSchema(tool.inputSchema),
      connectionId: connection.id,
      connectionName: connection.name,
      run: async (input: unknown, signal?: AbortSignal) => {
        const parsed = tool.inputSchema.safeParse(input);
        if (!parsed.success) {
          throw new RuleViolationError({
            message: `Invalid input: ${parsed.error.issues.map((issue: z.ZodIssue) => issue.message).join("; ")}`
          });
        }
        return tool.run(connection, parsed.data, { ...deps, signal });
      }
    }));
  });
};
