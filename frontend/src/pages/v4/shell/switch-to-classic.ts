import { useNavigate } from "@tanstack/react-router";

import { isV4Enforced, setV4Preference } from "@app/helpers/v4AppFlag";
import { grantClassicPass } from "@app/helpers/v4Bridge";
import type { V4SwitchSource } from "@app/lib/analytics";

import { toast } from "../access/toast";
import { useV4Session } from "../data/session/contract";

export const useSwitchToClassic = () => {
  const navigate = useNavigate();
  const { organization } = useV4Session();
  return (v3Href: string, source: V4SwitchSource) => {
    if (!setV4Preference(false, { source, orgId: organization.id })) {
      toast({
        tone: "bad",
        title: "Couldn't switch to classic UI",
        description: "This browser blocked saving the setting."
      });
      return;
    }
    if (isV4Enforced()) grantClassicPass();
    navigate({ href: v3Href, replace: true });
  };
};
