import { useLocation, useNavigate, useRouteContext } from "@tanstack/react-router";

import { createNotification } from "@app/components/notifications";
import {
  Button,
  Card,
  CardAction,
  CardDescription,
  CardHeader,
  CardTitle
} from "@app/components/v3";
import { setV4Preference } from "@app/helpers/v4AppFlag";
import { toV4Href } from "@app/helpers/v4Bridge";

export const NewUiSection = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const orgId = useRouteContext({
    from: "/_authenticate",
    select: (context) => context.organizationId
  });

  const switchToNewUi = () => {
    if (!setV4Preference(true, { source: "settings-card", orgId })) {
      createNotification({
        type: "error",
        text: "Couldn't switch to the new UI. This browser blocked saving the setting."
      });
      return;
    }
    navigate({ href: toV4Href(location.href), replace: true });
  };

  return (
    <Card className="gap-0 overflow-hidden p-0">
      <CardHeader className="p-6">
        <CardTitle className="font-alliance">New UI</CardTitle>
        <CardDescription>
          Applies to this browser. Switch back anytime from the account menu.
        </CardDescription>
        <CardAction>
          <Button variant="outline" size="sm" onClick={switchToNewUi}>
            Switch to new UI
          </Button>
        </CardAction>
      </CardHeader>
    </Card>
  );
};
