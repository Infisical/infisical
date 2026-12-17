import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";

import {
  Button,
  Card,
  CardAction,
  CardDescription,
  CardHeader,
  CardTitle,
  ConfirmationAlertDialog
} from "@app/components/v3";
import { useOrganization } from "@app/context";
import {
  INFRA_STACK_COPY,
  infraManagerActions,
  useInfraProject
} from "@app/hooks/api/infraManager";

import { runInfraAction } from "../../components/runInfraAction";
import { useInfraStackRef } from "../../components/useInfraScope";

export const DeleteStackSection = () => {
  const ref = useInfraStackRef();
  const { currentOrg } = useOrganization();
  const navigate = useNavigate();
  const { stack } = useInfraProject(ref.projectId, ref.stackId);
  const [isOpen, setIsOpen] = useState(false);
  const name = stack?.name ?? "";

  return (
    <Card>
      <CardHeader>
        <CardTitle>Delete Stack</CardTitle>
        <CardDescription>{INFRA_STACK_COPY.deleteDescription}</CardDescription>
        <CardAction>
          <Button variant="danger" onClick={() => setIsOpen(true)}>
            Delete Stack
          </Button>
        </CardAction>
      </CardHeader>
      <ConfirmationAlertDialog
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        title={INFRA_STACK_COPY.deleteTitle(name)}
        description={INFRA_STACK_COPY.deleteDescription}
        confirmKey={name}
        onConfirm={async () => {
          const isDeleted = await runInfraAction(
            infraManagerActions.deleteStack(ref),
            `Stack ${name} deleted`,
            "Couldn't delete the stack"
          );
          if (isDeleted) {
            setIsOpen(false);
            navigate({
              to: "/organizations/$orgId/projects/infra-management/$projectId/stacks",
              params: { orgId: currentOrg.id, projectId: ref.projectId }
            });
          }
        }}
      />
    </Card>
  );
};
