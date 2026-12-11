import {
  Button,
  Card,
  CardAction,
  CardDescription,
  CardHeader,
  CardTitle
} from "@app/components/v3";
import { useSwitchToNewUi } from "@app/components/v4-rollout";

export const NewUiSection = () => {
  const switchToNewUi = useSwitchToNewUi("settings-card");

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
