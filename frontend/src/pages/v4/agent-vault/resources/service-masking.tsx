import { useState } from "react";
import { Field } from "@infisical/cipher/ui/field";
import { Stack } from "@infisical/cipher/ui/layout";
import { MultiSelect } from "@infisical/cipher/ui/multi-select";
import { TagsInput } from "@infisical/cipher/ui/tags-input";
import { Textarea } from "@infisical/cipher/ui/textarea";

import type { TServiceForm } from "@app/components/agent-vault/service-sheet/serviceSchema";
import {
  maskingJsonKeyError,
  RESPONSE_MASKING_PRESET_LABELS,
  RESPONSE_MASKING_PRESETS
} from "@app/helpers/agentVaultResponseMasking";

type Props = {
  form: TServiceForm;
  set: <K extends keyof TServiceForm>(key: K, value: TServiceForm[K]) => void;
  err: (key: string) => string | undefined;
};

// Patterns are typed one per line rather than as tags, because a tag input splits on the commas a pattern such as
// \d{1,3} holds. The raw text is kept here so a blank line being typed isn't dropped as the list is parsed.
export const MaskingFields = ({ form, set, err }: Props) => {
  const [patternText, setPatternText] = useState(() => form.maskPatterns.join("\n"));

  return (
    <Stack gap={16}>
      <Field
        label="Common values"
        optional
        description="Kinds of value Infisical knows how to find."
        wide
      >
        <MultiSelect
          label="Common values"
          placeholder="None"
          options={RESPONSE_MASKING_PRESETS.map((preset) => ({
            value: preset,
            label: RESPONSE_MASKING_PRESET_LABELS[preset]
          }))}
          value={form.maskPresets}
          onChange={(presets) => set("maskPresets", presets as TServiceForm["maskPresets"])}
        />
      </Field>
      <Field
        label="Patterns"
        optional
        description="Regular expressions in RE2 syntax, one per line. Every match is replaced."
        error={err("maskPatterns")}
        wide
      >
        <Textarea
          mono
          rows={3}
          maxRows={10}
          placeholder="SN-\d{6}"
          value={patternText}
          aria-invalid={Boolean(err("maskPatterns")) || undefined}
          onChange={(event) => {
            setPatternText(event.target.value);
            set(
              "maskPatterns",
              // Trimmed like v3's list, since a stray space would never match and can't be seen once saved.
              event.target.value
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter((line) => line !== "")
            );
          }}
        />
      </Field>
      <Field
        label="JSON keys"
        optional
        description="The whole value of each key is replaced, at any depth and in any case."
        error={err("maskJsonKeys")}
        wide
      >
        <TagsInput
          label="JSON keys"
          mono
          value={form.maskJsonKeys}
          draft={form.maskJsonKeyDraft}
          invalid={Boolean(err("maskJsonKeys"))}
          placeholder="serialNumber"
          validate={(key, keys) => maskingJsonKeyError(key, [...keys]) ?? undefined}
          onDraftChange={(draft) => set("maskJsonKeyDraft", draft)}
          onChange={(keys) => set("maskJsonKeys", keys)}
        />
      </Field>
    </Stack>
  );
};
