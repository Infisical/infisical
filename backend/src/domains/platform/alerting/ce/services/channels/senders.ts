import { TDomainMailer } from "@app/domains/lib/mail";
import {
  TChatDeliveryService,
  TWorkflowIntegrationService
} from "@app/domains/platform/workflow-integrations/ce/module";

import { AlertChannelType } from "../../models/enums";
import {
  TAlertChannelCiphers,
  TAlertChannelSenders,
  TAlertSlackMessageStore,
  TIncidentIoClient,
  TMicrosoftTeamsWebhookClient,
  TPagerDutyClient,
  TSlackWebhookClient,
  TWebhookClient
} from "../dependencies";
import { EmailChannelSender } from "./email/sender";
import { IncidentIoChannelSender } from "./incident-io/sender";
import { MicrosoftTeamsChannelSender } from "./microsoft-teams/sender";
import { PagerDutyChannelSender } from "./pagerduty/sender";
import { SlackAppChannelSender } from "./slack-app/sender";
import { SlackChannelSender } from "./slack/sender";
import { WebhookChannelSender } from "./webhook/sender";

export type TAlertChannelSenderDeps = {
  mailer: Pick<TDomainMailer, "sendMail">;
  slackWebhookClient: TSlackWebhookClient;
  microsoftTeamsWebhookClient: TMicrosoftTeamsWebhookClient;
  webhookClient: TWebhookClient;
  pagerDutyClient: TPagerDutyClient;
  incidentIoClient: TIncidentIoClient;
  chatDeliveryService: TChatDeliveryService;
  workflowIntegrationService: TWorkflowIntegrationService;
  ciphers: TAlertChannelCiphers;
  alertSlackMessageStore: Pick<TAlertSlackMessageStore, "create">;
  // ALERT_WEBHOOK_ALLOW_HTTP: whether webhook channels may use http:// URLs.
  allowHttpWebhooks: boolean;
  // Refusals on Infisical Cloud leave out the environment variables a self-hosted admin could set.
  isCloud: boolean;
};

export const buildAlertChannelSenders = (deps: TAlertChannelSenderDeps): TAlertChannelSenders => ({
  [AlertChannelType.Email]: new EmailChannelSender(deps.mailer),
  [AlertChannelType.Slack]: new SlackChannelSender(deps.slackWebhookClient),
  [AlertChannelType.SlackApp]: new SlackAppChannelSender(
    deps.chatDeliveryService,
    deps.workflowIntegrationService,
    deps.ciphers,
    deps.alertSlackMessageStore
  ),
  [AlertChannelType.Webhook]: new WebhookChannelSender(deps.webhookClient, deps.allowHttpWebhooks, deps.isCloud),
  [AlertChannelType.PagerDuty]: new PagerDutyChannelSender(deps.pagerDutyClient),
  [AlertChannelType.MicrosoftTeams]: new MicrosoftTeamsChannelSender(deps.microsoftTeamsWebhookClient),
  [AlertChannelType.IncidentIo]: new IncidentIoChannelSender(deps.incidentIoClient)
});
