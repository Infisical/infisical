import { useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Button } from "@infisical/cipher/ui/button";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Loader } from "@infisical/cipher/ui/loader";
import { Toaster, toast } from "@infisical/cipher/ui/sonner";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { z } from "zod";

import {
  clearCreatedOrganizationListCache,
  prepareCreatedOrganizationMfaHandoff
} from "@app/helpers/organizationCreation";
import { consumeLoginRedirectUrl } from "@app/helpers/sessionStorage";
import {
  fetchOrganizations,
  organizationKeys,
  useCreateOrg,
  useLogoutUser,
  useSelectOrganization
} from "@app/hooks/api";
import { GenericResourceNameSchema } from "@app/lib/schemas";

import { v4Path } from "../../links";
import { AuthPage } from "../components/AuthPage";

const PERSONAL_ORG_NAME = "Personal Org";
const CREATION_STARTED_KEY = "personalOrgCreationStarted";

const generatePersonalOrgName = (existingNames: string[]) => {
  const taken = new Set(existingNames.map((name) => name.trim().toLowerCase()));
  const isTaken = (candidate: string) => taken.has(candidate.trim().toLowerCase());
  if (!isTaken(PERSONAL_ORG_NAME)) return PERSONAL_ORG_NAME;
  let suffix = 1;
  while (isTaken(`${PERSONAL_ORG_NAME} ${suffix}`)) suffix += 1;
  return `${PERSONAL_ORG_NAME} ${suffix}`;
};

const formSchema = z.object({
  name: GenericResourceNameSchema.nonempty({ message: "Name is required" })
});

const CreateOrgForm = ({ isPreview }: { isPreview: boolean }) => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { mutateAsync: createOrg } = useCreateOrg({ invalidate: false });
  const { mutateAsync: selectOrg } = useSelectOrganization({ deferLoginRedirect: true });
  const logout = useLogoutUser();
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting }
  } = useForm<z.infer<typeof formSchema>>({
    resolver: zodResolver(formSchema),
    defaultValues: { name: "" }
  });

  const onSubmit = async ({ name }: z.infer<typeof formSchema>) => {
    if (isPreview) return;
    const organization = await createOrg({ name });
    const result = await selectOrg({ organizationId: organization.id });
    if (result.isMfaEnabled) {
      navigate({
        to: v4Path("/login/select-organization"),
        search: prepareCreatedOrganizationMfaHandoff(queryClient, organization.id, result)
      });
      return;
    }
    localStorage.setItem("orgData.id", organization.id);
    const continuation = consumeLoginRedirectUrl(organization.id);
    if (continuation) {
      window.location.assign(continuation);
      return;
    }
    toast.success("Successfully created organization");
    navigate({ to: v4Path("/organizations/$orgId/projects"), params: { orgId: organization.id } });
  };

  return (
    <AuthPage variant="focused" pageTitle="Create Organization" title="Create an organization">
      <form onSubmit={handleSubmit(onSubmit)} noValidate>
        <Stack gap={16}>
          <Field label="Name" error={errors.name?.message}>
            <Input {...register("name")} size="lg" autoComplete="organization" />
          </Field>
          <Inline justify="between">
            <Button
              type="button"
              variant="outline"
              onClick={async () => {
                if (isPreview) return;
                await logout.mutateAsync();
                navigate({ to: v4Path("/login") });
              }}
            >
              Log out
            </Button>
            <Button type="submit" variant="accent" loading={isSubmitting}>
              Create organization
            </Button>
          </Inline>
        </Stack>
      </form>
    </AuthPage>
  );
};

export const NoOrgPage = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { preview } = useSearch({ from: "/v4/organizations/none" });
  const { mutateAsync: createOrg } = useCreateOrg({ invalidate: false });
  const { mutateAsync: selectOrg } = useSelectOrganization({ deferLoginRedirect: true });
  const hasRun = useRef(false);
  const [failed, setFailed] = useState(preview === "failed");

  useEffect(() => {
    if (preview || hasRun.current) return;
    hasRun.current = true;
    if (sessionStorage.getItem(CREATION_STARTED_KEY)) return;
    sessionStorage.setItem(CREATION_STARTED_KEY, "true");

    const createPersonalOrg = async () => {
      const existingOrgs = await fetchOrganizations().catch(() => []);
      const orgName = generatePersonalOrgName(existingOrgs.map((org) => org.name));

      let organization;
      try {
        organization = await createOrg({ name: orgName });
      } catch {
        toast.error("Couldn't create your organization automatically. Please create one below.");
        setFailed(true);
        hasRun.current = false;
        sessionStorage.removeItem(CREATION_STARTED_KEY);
        return;
      }

      try {
        const result = await selectOrg({ organizationId: organization.id });
        if (result.isMfaEnabled) {
          navigate({
            to: v4Path("/login/select-organization"),
            search: prepareCreatedOrganizationMfaHandoff(queryClient, organization.id, result)
          });
          return;
        }
        localStorage.setItem("orgData.id", organization.id);
        const continuation = consumeLoginRedirectUrl(organization.id);
        if (continuation) {
          window.location.assign(continuation);
          return;
        }
        navigate({
          to: v4Path("/organizations/$orgId/projects"),
          params: { orgId: organization.id }
        });
      } catch {
        toast.error(
          "Created your organization, but couldn't open it automatically. Redirecting..."
        );
        await queryClient.invalidateQueries({ queryKey: organizationKeys.getUserOrganizations });
        clearCreatedOrganizationListCache(queryClient);
        navigate({ to: v4Path("/login/select-organization") });
      } finally {
        sessionStorage.removeItem(CREATION_STARTED_KEY);
      }
    };

    createPersonalOrg();
  }, [createOrg, selectOrg, navigate, queryClient]);

  return (
    <>
      {failed ? (
        <CreateOrgForm isPreview={Boolean(preview)} />
      ) : (
        <Loader size="page" label="Setting up your organization" className="flex-1" />
      )}
      <Toaster />
    </>
  );
};
