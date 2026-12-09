import { AlertTriangleIcon, BellIcon, HashIcon, LinkIcon, MailIcon } from "lucide-react";
import { BsMicrosoftTeams } from "react-icons/bs";

import { AlertChannelType } from "@app/hooks/api/alerts";

export type ChannelIcon = typeof MailIcon | typeof BsMicrosoftTeams;

const CHANNEL_ICONS: Record<AlertChannelType, ChannelIcon> = {
  [AlertChannelType.Email]: MailIcon,
  [AlertChannelType.SlackApp]: HashIcon,
  [AlertChannelType.Slack]: HashIcon,
  [AlertChannelType.MicrosoftTeams]: BsMicrosoftTeams,
  [AlertChannelType.Webhook]: LinkIcon,
  [AlertChannelType.PagerDuty]: AlertTriangleIcon
};

export const getChannelIcon = (channelType: AlertChannelType): ChannelIcon =>
  CHANNEL_ICONS[channelType] ?? BellIcon;
