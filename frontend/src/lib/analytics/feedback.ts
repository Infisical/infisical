import type { UiVersion } from "./events";

export const FEEDBACK_SURVEY = {
  id: "01a25319-86ed-0000-4388-1fc91eb677f5",
  name: "v4 feedback",
  feedbackQuestion: {
    id: "d92e307d-ebc3-4b4c-8fd6-2e212e93b898",
    question: "What's on your mind?"
  },
  sentimentQuestion: {
    id: "aa05be14-e767-4388-93b3-759801af992b",
    question: "How's it going?"
  }
} as const;

export const FEEDBACK_MAX_LENGTH = 2000;

export type FeedbackSentiment = "Positive" | "Neutral" | "Negative";

export type FeedbackSubmission = {
  feedback: string;
  sentiment?: FeedbackSentiment;
  page: string;
  uiVersion: UiVersion;
  orgName: string;
  orgPlan?: string;
  submitterName?: string;
  submitterEmail: string;
};

export type FeedbackSurveySentProperties = {
  $survey_id: string;
  $survey_name: string;
  $survey_completed: true;
  $survey_submission_id: string;
  $survey_questions: { id: string; question: string; response?: string }[];
  [response: `$survey_response_${string}`]: string | undefined;
  feedback_page: string;
  ui_version: UiVersion;
  org_name: string;
  org_plan?: string;
  submitter_name?: string;
  submitter_email: string;
};

export const feedbackSurveyProperties = ({
  feedback,
  sentiment,
  page,
  uiVersion,
  orgName,
  orgPlan,
  submitterName,
  submitterEmail
}: FeedbackSubmission): FeedbackSurveySentProperties => {
  const { feedbackQuestion, sentimentQuestion } = FEEDBACK_SURVEY;
  const text = feedback.trim().slice(0, FEEDBACK_MAX_LENGTH);
  const responses: Record<`$survey_response_${string}`, string | undefined> = {
    [`$survey_response_${feedbackQuestion.id}`]: text,
    [`$survey_response_${sentimentQuestion.id}`]: sentiment
  };
  return {
    $survey_id: FEEDBACK_SURVEY.id,
    $survey_name: FEEDBACK_SURVEY.name,
    $survey_completed: true,
    $survey_submission_id: crypto.randomUUID(),
    $survey_questions: [
      { ...feedbackQuestion, response: text },
      { ...sentimentQuestion, response: sentiment }
    ],
    ...responses,
    feedback_page: page,
    ui_version: uiVersion,
    org_name: orgName,
    org_plan: orgPlan,
    submitter_name: submitterName || undefined,
    submitter_email: submitterEmail
  };
};

const routeSegment = (segment: string) => segment !== "" && !segment.startsWith("_");

export const feedbackPage = (routeId: string) =>
  `/${routeId.split("/").filter(routeSegment).join("/")}`;
