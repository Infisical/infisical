import { FC } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import z from "zod";

import { createNotification } from "@app/components/notifications";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
  FieldLabel,
  Input
} from "@app/components/v3";
import { prepareCreatedOrganizationMfaHandoff } from "@app/helpers/organizationCreation";
import { consumeLoginRedirectUrl } from "@app/helpers/sessionStorage";
import { useCreateOrg, useLogoutUser, useSelectOrganization } from "@app/hooks/api";
import { GenericResourceNameSchema } from "@app/lib/schemas";

const schema = z
  .object({
    name: GenericResourceNameSchema.nonempty({ message: "Name is required" })
  })
  .required();

export type FormData = z.infer<typeof schema>;

interface CreateOrgModalProps {
  isOpen: boolean;
  onClose?: () => void;
  logoutOnClose?: boolean;
}

export const CreateOrgModal: FC<CreateOrgModalProps> = ({ isOpen, onClose, logoutOnClose }) => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const {
    control,
    handleSubmit,
    reset,
    formState: { isSubmitting }
  } = useForm<FormData>({
    resolver: zodResolver(schema),
    defaultValues: {
      name: ""
    }
  });

  const { mutateAsync: createOrg } = useCreateOrg({
    invalidate: false
  });
  const { mutateAsync: selectOrg } = useSelectOrganization({
    deferLoginRedirect: Boolean(logoutOnClose)
  });
  const logout = useLogoutUser();

  const onFormSubmit = async ({ name }: FormData) => {
    const organization = await createOrg({ name });

    const result = await selectOrg({ organizationId: organization.id });
    if (logoutOnClose) {
      if (result.isMfaEnabled) {
        navigate({
          to: "/login/select-organization",
          search: prepareCreatedOrganizationMfaHandoff(queryClient, organization.id, result)
        });
        return;
      }
      const continuation = consumeLoginRedirectUrl(organization.id);
      if (continuation) {
        localStorage.setItem("orgData.id", organization.id);
        window.location.assign(continuation);
        return;
      }
    }

    createNotification({
      text: "Successfully created organization",
      type: "success"
    });

    navigate({
      to: "/organizations/$orgId/projects",
      params: { orgId: organization.id }
    });

    localStorage.setItem("orgData.id", organization.id);

    reset();
    onClose?.();
  };

  const handleOpenChange = async (open: boolean) => {
    if (!open) {
      reset();
      if (logoutOnClose) {
        await logout.mutateAsync();
        navigate({ to: "/login" });
      } else {
        onClose?.();
      }
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Create Organization</DialogTitle>
          <DialogDescription>
            Welcome! It looks like you haven&apos;t joined or created an organization yet. Create
            one to get started.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit(onFormSubmit)}>
          <Controller
            control={control}
            defaultValue=""
            name="name"
            render={({ field, fieldState: { error } }) => (
              <div className="mb-4">
                <FieldLabel>Name</FieldLabel>
                <Input
                  {...field}
                  placeholder="Acme Corp"
                  className="h-10"
                  autoComplete="off"
                  name="organization-name"
                />
                {error && <FieldError>{error.message}</FieldError>}
              </div>
            )}
          />
          <DialogFooter>
            {onClose && (
              <Button type="button" variant="outline" onClick={onClose}>
                Cancel
              </Button>
            )}
            <Button
              type="submit"
              variant="project"
              isPending={isSubmitting}
              isDisabled={isSubmitting}
            >
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
