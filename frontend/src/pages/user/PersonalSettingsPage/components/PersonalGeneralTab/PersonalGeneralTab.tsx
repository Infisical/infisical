import { useSessionV4Rollout } from "@app/components/v4-rollout";

import { DeleteAccountSection } from "../DeleteAccountSection";
import { NewUiSection } from "../NewUiSection";
import { SessionsSection } from "../SessionsSection";
import { UserNameSection } from "../UserNameSection";

export const PersonalGeneralTab = () => {
  const { isProminent, isPending } = useSessionV4Rollout();

  if (isPending) return null;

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
