import { useLocation, useNavigate } from "@tanstack/react-router";

import { createNotification } from "@app/components/notifications";
import { setV4Preference } from "@app/helpers/v4AppFlag";
import { toV4Href } from "@app/helpers/v4Bridge";

export const useSwitchToNewUi = () => {
  const navigate = useNavigate();
  const location = useLocation();

  return () => {
    if (!setV4Preference(true)) {
      createNotification({
        type: "error",
        text: "Couldn't switch to the new UI. This browser blocked saving the setting."
      });
      return;
    }
    navigate({ href: toV4Href(location.href), replace: true });
  };
};
