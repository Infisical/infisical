import { ReactNode } from "react";

import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Empty,
  EmptyHeader,
  EmptyTitle
} from "@app/components/v3";

type Props = {
  title: string;
  description?: string;
  count: number;
  emptyText: string;
  action?: ReactNode;
  children?: ReactNode;
};

export const TemplateV2SectionCard = ({
  title,
  description,
  count,
  emptyText,
  action,
  children
}: Props) => (
  <Card>
    <CardHeader>
      <CardTitle>
        {title}
        <span className="text-sm font-normal text-muted">{count}</span>
      </CardTitle>
      {description && <CardDescription>{description}</CardDescription>}
      {action && <CardAction>{action}</CardAction>}
    </CardHeader>
    <CardContent>
      {count > 0 ? (
        children
      ) : (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyTitle>{emptyText}</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
    </CardContent>
  </Card>
);
