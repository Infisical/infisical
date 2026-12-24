import { useId } from "react";
import { Stack } from "@infisical/cipher/ui/layout";

import { useServerConfig } from "@app/context";

import { AuthPage } from "../../../auth/components/AuthPage";
import { V4NotFoundPage } from "../../../V4NotFoundPage";
import { useShareSecretForm } from "../../share-secret-form";
import { usePublicSecretSharing } from "../PublicLayout";
import { ShareHalftone } from "../ShareHalftone";

export const ShareSecretPage = () => {
  const { config } = useServerConfig();
  const adapter = usePublicSecretSharing();
  const formId = useId();
  const create = adapter.useCreatePublicSharedSecret();
  const form = useShareSecretForm({ isPublic: true, create, formId });
  if (config.isPublicSecretSharingDisabled) return <V4NotFoundPage />;
  return (
    <AuthPage
      variant="focused"
      pageTitle="Securely Share Secrets"
      title={form.title}
      description={form.hasResult ? "Save the link before you leave this page." : undefined}
      decal={<ShareHalftone />}
    >
      <Stack gap={24}>
        {form.body}
        {form.actions}
      </Stack>
    </AuthPage>
  );
};
