export const honeyTokenCategories = ["All", "Cloud Providers", "AI & LLM"];

export const honeyTokenBadges = (honeyToken) => [
  { label: honeyToken.detection, color: honeyToken.detection === "Every use" ? "green" : "orange" },
  { label: honeyToken.category },
];

export const honeyTokens = [
  {
    name: "AWS",
    slug: "aws",
    path: "/documentation/platform/honey-tokens/aws",
    description:
      "Plant decoy AWS access keys that record every AWS API call made with them and alert your team. No setup on Infisical Cloud.",
    category: "Cloud Providers",
    detection: "Every use",
  },
  {
    name: "OpenAI",
    slug: "openai",
    path: "/documentation/platform/honey-tokens/openai",
    description:
      "Plant decoy OpenAI API keys that alert the first time anyone uses them. Needs an OpenAI connection.",
    category: "AI & LLM",
    detection: "First use",
  },
];
