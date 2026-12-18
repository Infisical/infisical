import { ToggleGroup, ToggleGroupItem } from "@infisical/cipher/ui/toggle-group";
import { useNavigate } from "@tanstack/react-router";

import { ALL_RESOURCES_TAB, MY_RESOURCES_TAB } from "@app/helpers/agentVaultResourceView";

export const ResourceViewToggle = ({ isAll, noun }: { isAll: boolean; noun: string }) => {
  const navigate = useNavigate();
  return (
    <ToggleGroup
      type="single"
      aria-label={`Which ${noun}`}
      value={isAll ? ALL_RESOURCES_TAB : MY_RESOURCES_TAB}
      onValueChange={(next) => {
        if (!next) return;
        navigate({
          to: ".",
          search: (prev: Record<string, unknown>) => ({ ...prev, selectedTab: next })
        } as never);
      }}
    >
      <ToggleGroupItem value={ALL_RESOURCES_TAB}>{`All ${noun}`}</ToggleGroupItem>
      <ToggleGroupItem value={MY_RESOURCES_TAB}>{`My ${noun}`}</ToggleGroupItem>
    </ToggleGroup>
  );
};
