import { Heading, Section, Text } from "@react-email/components";
import React from "react";

import { BaseButton } from "./BaseButton";
import { BaseEmailWrapper, BaseEmailWrapperProps } from "./BaseEmailWrapper";

interface PkiApprovalRequestDecidedTemplateProps extends Omit<BaseEmailWrapperProps, "title" | "preview" | "children"> {
  title: string;
  decision: "approved" | "rejected";
  requestType: string;
  requestDescription: string;
  decidedBy?: string;
  comment?: string;
  requestUrl: string;
}

export const PkiApprovalRequestDecidedTemplate = ({
  siteUrl,
  title,
  decision,
  requestType,
  requestDescription,
  decidedBy,
  comment,
  requestUrl
}: PkiApprovalRequestDecidedTemplateProps) => {
  return (
    <BaseEmailWrapper title={title} preview={`Your ${requestType} was ${decision}.`} siteUrl={siteUrl}>
      <Heading className="text-black text-[18px] leading-[28px] text-center font-normal p-0 mx-0">
        Your {requestType} was <strong>{decision}</strong>
      </Heading>
      <Section className="px-[24px] mb-[28px] mt-[36px] pt-[12px] pb-[8px] border border-solid border-gray-200 rounded-md bg-gray-50">
        <Text className="text-black text-[14px] leading-[24px] [overflow-wrap:anywhere]">
          {decidedBy ? (
            <>
              <strong>{decidedBy}</strong> {decision} your {requestDescription}.
            </>
          ) : (
            <>
              Your {requestDescription} was {decision}.
            </>
          )}
        </Text>
        {comment && (
          <Text className="text-[14px] text-slate-700 leading-[24px] whitespace-pre-wrap [overflow-wrap:anywhere]">
            <strong className="text-black">Comment:</strong> "{comment}"
          </Text>
        )}
      </Section>
      <Section className="text-center">
        <BaseButton href={requestUrl}>View Request</BaseButton>
      </Section>
    </BaseEmailWrapper>
  );
};

export default PkiApprovalRequestDecidedTemplate;

PkiApprovalRequestDecidedTemplate.PreviewProps = {
  title: "Certificate Request Rejected",
  decision: "rejected",
  requestType: "certificate request",
  requestDescription: "request for the certificate 'payments-api.example.com'",
  decidedBy: "Alice Approver",
  comment: "Max 90 days for this profile.",
  requestUrl: "https://infisical.com",
  siteUrl: "https://infisical.com"
} as PkiApprovalRequestDecidedTemplateProps;
