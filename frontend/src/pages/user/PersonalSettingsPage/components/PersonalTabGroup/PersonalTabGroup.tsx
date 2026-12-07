import { Tabs, TabsContent, TabsList, TabsTrigger } from "@app/components/v3";

import { PersonalAuthTab } from "../PersonalAuthTab";
import { PersonalGeneralTab } from "../PersonalGeneralTab";

type PersonalSettingsTab = "general" | "authentication";

type Props = {
  selectedTab: PersonalSettingsTab;
  onTabChange: (tab: PersonalSettingsTab) => void;
};

const tabs = [
  { name: "General", key: "general" },
  { name: "Authentication", key: "authentication" }
] satisfies { name: string; key: PersonalSettingsTab }[];

export const PersonalTabGroup = ({ selectedTab, onTabChange }: Props) => {
  return (
    <Tabs
      value={selectedTab}
      onValueChange={(value) => onTabChange(value as PersonalSettingsTab)}
      className="mt-8"
    >
      <TabsList variant="filled" aria-label="Personal settings sections">
        {tabs.map(({ name, key }) => (
          <TabsTrigger value={key} key={key}>
            {name}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value="general">
        <PersonalGeneralTab />
      </TabsContent>
      <TabsContent value="authentication">
        <PersonalAuthTab />
      </TabsContent>
    </Tabs>
  );
};
