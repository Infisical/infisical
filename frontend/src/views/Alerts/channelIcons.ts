import { AlertTriangleIcon, BellIcon, HashIcon, LinkIcon, MailIcon, SirenIcon } from "lucide-react";

import { AlertChannelType } from "@app/hooks/api/alerts";

export type LucideIcon = typeof MailIcon;

const CHANNEL_ICONS: Record<AlertChannelType, LucideIcon> = {
  [AlertChannelType.Email]: MailIcon,
  [AlertChannelType.SlackApp]: HashIcon,
  [AlertChannelType.Slack]: HashIcon,
  [AlertChannelType.Webhook]: LinkIcon,
  [AlertChannelType.PagerDuty]: AlertTriangleIcon,
  [AlertChannelType.IncidentIo]: SirenIcon
};

export const getChannelIcon = (channelType: AlertChannelType): LucideIcon =>
  CHANNEL_ICONS[channelType] ?? BellIcon;
