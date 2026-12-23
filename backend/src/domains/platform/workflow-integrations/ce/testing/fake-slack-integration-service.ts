import { EntityNotFoundError } from "@app/domains/lib/errors";

import { WorkflowIntegrationProvider } from "../models/enums";
import { WorkflowIntegration } from "../models/workflow-integration";
import { TSlackIntegrationService } from "../services/slack-integration/service";

const domainRoute = (method: string) => async (): Promise<never> => {
  throw new Error(`FakeSlackIntegrationService.${method} is the domain's own route; test it on the real service`);
};

// For products that read about a Slack integration: assertCanRead answers like the real one over `add`ed integrations
// (another org's, or a Teams one, reads as missing) and records each id it was asked about in `reads`.
export class FakeSlackIntegrationService implements TSlackIntegrationService {
  readonly reads: string[] = [];

  private readonly integrations = new Map<string, WorkflowIntegration>();

  add = (...integrations: WorkflowIntegration[]) => {
    integrations.forEach((integration) => this.integrations.set(integration.id, integration));
    return this;
  };

  assertCanRead: TSlackIntegrationService["assertCanRead"] = async ({ actor, id }) => {
    this.reads.push(id);
    const integration = this.integrations.get(id);
    if (!integration?.belongsTo(actor.org.id, WorkflowIntegrationProvider.Slack)) {
      throw new EntityNotFoundError({ message: `Slack integration with ID ${id} not found` });
    }
    return integration;
  };

  getInstallUrl = domainRoute("getInstallUrl");

  getReinstallUrl = domainRoute("getReinstallUrl");

  handleOAuthCallback = domainRoute("handleOAuthCallback");

  list = domainRoute("list");

  getById = domainRoute("getById");

  listChannels = domainRoute("listChannels");

  update = domainRoute("update");

  delete = domainRoute("delete");

  slashCommandsReadiness = domainRoute("slashCommandsReadiness");
}
