import { useFormContext } from "react-hook-form";

import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";

import { THoneyTokenForm } from "../schemas";
import { AwsHoneyTokenMappingFields } from "./AwsHoneyTokenMappingFields";
import { OpenAIHoneyTokenMappingFields } from "./OpenAIHoneyTokenMappingFields";

const COMPONENT_MAP: Record<HoneyTokenType, React.FC> = {
  [HoneyTokenType.AWS]: AwsHoneyTokenMappingFields,
  [HoneyTokenType.OpenAI]: OpenAIHoneyTokenMappingFields
};

export const HoneyTokenMappingFields = () => {
  const { watch } = useFormContext<THoneyTokenForm>();

  const honeyTokenType = watch("type");

  const Component = COMPONENT_MAP[honeyTokenType];

  return <Component />;
};
