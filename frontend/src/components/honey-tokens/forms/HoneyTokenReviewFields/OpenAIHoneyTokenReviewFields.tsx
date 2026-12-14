import { useFormContext } from "react-hook-form";

import { Detail, DetailLabel, DetailValue } from "@app/components/v3";
import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";

import { THoneyTokenForm } from "../schemas";
import { HoneyTokenReviewSection } from "./HoneyTokenReviewSection";

export const OpenAIHoneyTokenReviewFields = () => {
  const { watch } = useFormContext<THoneyTokenForm & { type: HoneyTokenType.OpenAI }>();

  const { apiKey } = watch("secretsMapping");

  return (
    <HoneyTokenReviewSection label="Secret Mapping">
      <Detail>
        <DetailLabel>API Key</DetailLabel>
        <DetailValue>{apiKey}</DetailValue>
      </Detail>
    </HoneyTokenReviewSection>
  );
};
