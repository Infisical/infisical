import { useSessionV4Rollout } from "@app/components/v4-rollout";

import { DeleteAccountSection } from "../DeleteAccountSection";
import { NewUiSection } from "../NewUiSection";
import { SessionsSection } from "../SessionsSection";
import { UserNameSection } from "../UserNameSection";

export const PersonalGeneralTab = () => {
  const { isProminent } = useSessionV4Rollout();

  return (
    <div className="flex flex-col gap-6">
      {isProminent && <NewUiSection />}
      <UserNameSection />
      <SessionsSection />
      {!isProminent && <NewUiSection />}
      <DeleteAccountSection />
    </div>
  );
};
