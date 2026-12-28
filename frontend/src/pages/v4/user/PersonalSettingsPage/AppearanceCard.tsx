import { Field } from "@infisical/cipher/ui/field";
import { SettingsCard } from "@infisical/cipher/ui/settings-card";
import { ToggleGroup, ToggleGroupItem } from "@infisical/cipher/ui/toggle-group";

import { useV4AppearanceChoice } from "../../useV4Appearance";
import { useV4ThemeChoice } from "../../useV4Theme";

const themeOptions = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" }
] as const;

export const AppearanceCard = () => {
  const theme = useV4ThemeChoice("personal-settings");
  const appearance = useV4AppearanceChoice();

  return (
    <SettingsCard title="Appearance">
      <Field group label="Theme">
        <ToggleGroup
          type="single"
          aria-label="Theme"
          value={theme.theme}
          onValueChange={(value) => value && theme.setTheme(value)}
        >
          {themeOptions.map((option) => (
            <ToggleGroupItem key={option.value} value={option.value}>
              {option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </Field>
      <Field group label="Corners">
        <ToggleGroup
          type="single"
          aria-label="Corners"
          value={appearance.value.corners}
          onValueChange={(value) =>
            value && appearance.set({ corners: value === "round" ? "round" : "square" })
          }
        >
          <ToggleGroupItem value="square">Square</ToggleGroupItem>
          <ToggleGroupItem value="round">Rounded</ToggleGroupItem>
        </ToggleGroup>
      </Field>
      <Field group label="Pointer cursor">
        <ToggleGroup
          type="single"
          aria-label="Pointer cursor"
          value={appearance.value.cursor}
          onValueChange={(value) =>
            value && appearance.set({ cursor: value === "controls" ? "controls" : "links" })
          }
        >
          <ToggleGroupItem value="links">Links only</ToggleGroupItem>
          <ToggleGroupItem value="controls">Links and controls</ToggleGroupItem>
        </ToggleGroup>
      </Field>
    </SettingsCard>
  );
};
