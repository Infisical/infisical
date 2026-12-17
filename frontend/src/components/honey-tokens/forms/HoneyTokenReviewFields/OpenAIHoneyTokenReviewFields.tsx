import { useFormContext } from "react-hook-form";

import { Detail, DetailLabel, DetailValue } from "@app/components/v3";
import { useProject } from "@app/context";
import { OpenAIHoneyTokenProjectMode } from "@app/helpers/honeyTokens";
import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";
import { useListOpenAIHoneyTokenProjects } from "@app/hooks/api/honeyTokens/queries";

import { THoneyTokenForm } from "../schemas";
import { HoneyTokenReviewSection } from "./HoneyTokenReviewSection";

export const OpenAIHoneyTokenReviewFields = () => {
  const { watch } = useFormContext<THoneyTokenForm & { type: HoneyTokenType.OpenAI }>();
  const { currentProject } = useProject();

  const { apiKey } = watch("secretsMapping");
  const connectionId = watch("connectionId");
  const { openaiProjectMode, openaiProjectId, newOpenAIProjectName } = watch("openaiProject");
  const { data: projects } = useListOpenAIHoneyTokenProjects({
    projectId: currentProject.id,
    connectionId,
    enabled: openaiProjectMode !== OpenAIHoneyTokenProjectMode.New
  });

  return (
    <>
      <HoneyTokenReviewSection label="OpenAI Project">
        <Detail>
          <DetailLabel>Project</DetailLabel>
          <DetailValue>
            {openaiProjectMode === OpenAIHoneyTokenProjectMode.New
              ? `New project: ${newOpenAIProjectName?.trim()}`
              : (projects?.find((project) => project.id === openaiProjectId)?.name ??
                openaiProjectId)}
          </DetailValue>
        </Detail>
      </HoneyTokenReviewSection>
      <HoneyTokenReviewSection label="Secret Mapping">
        <Detail>
          <DetailLabel>API Key</DetailLabel>
          <DetailValue>{apiKey}</DetailValue>
        </Detail>
      </HoneyTokenReviewSection>
    </>
  );
};
