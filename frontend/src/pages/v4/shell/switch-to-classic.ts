import { useNavigate } from "@tanstack/react-router";

import { setV4Preference } from "@app/helpers/v4AppFlag";

import { toast } from "../access/toast";

export const useSwitchToClassic = () => {
  const navigate = useNavigate();
  return (v3Href: string) => {
    if (!setV4Preference(false)) {
      toast({
        tone: "bad",
        title: "Couldn't switch to classic UI",
        description: "This browser blocked saving the setting."
      });
      return;
    }
    navigate({ href: v3Href, replace: true });
  };
};
