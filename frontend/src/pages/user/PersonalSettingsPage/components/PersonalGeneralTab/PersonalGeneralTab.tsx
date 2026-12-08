import { DeleteAccountSection } from "../DeleteAccountSection";
import { NewUiSection } from "../NewUiSection";
import { SessionsSection } from "../SessionsSection";
import { UserNameSection } from "../UserNameSection";

export const PersonalGeneralTab = () => {
  return (
    <div className="flex flex-col gap-6">
      <UserNameSection />
      <SessionsSection />
      <NewUiSection />
      <DeleteAccountSection />
    </div>
  );
};
