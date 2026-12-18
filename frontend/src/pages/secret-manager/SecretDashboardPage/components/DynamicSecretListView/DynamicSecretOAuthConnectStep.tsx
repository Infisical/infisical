import { useState } from "react";
import { Link2Icon, TriangleAlertIcon } from "lucide-react";

import { Alert, AlertDescription, AlertTitle, Button, DialogFooter } from "@app/components/v3";
import { useAuthorizeDynamicSecretOAuthConnection } from "@app/hooks/api";

export type TOAuthConnectPrompt =
  | { reason: "connect" }
  | { reason: "reauthorize"; message?: string };

type Props = {
  prompt: TOAuthConnectPrompt;
  dynamicSecretName: string;
  projectSlug: string;
  environment: string;
  secretPath: string;
  onClose: () => void;
};

export const DynamicSecretOAuthConnectStep = ({
  prompt,
  dynamicSecretName,
  projectSlug,
  environment,
  secretPath,
  onClose
}: Props) => {
  const authorize = useAuthorizeDynamicSecretOAuthConnection();
  const [isRedirecting, setIsRedirecting] = useState(false);

  const handleConnect = async () => {
    const { authorizationUrl } = await authorize.mutateAsync({
      dynamicSecretName,
      projectSlug,
      environmentSlug: environment,
      path: secretPath
    });
    setIsRedirecting(true);
    window.location.assign(authorizationUrl);
  };

  return (
    <div className="flex flex-col gap-4">
      {prompt.reason === "reauthorize" ? (
        <Alert variant="warning">
          <TriangleAlertIcon />
          <AlertTitle>Your connection needs to be renewed</AlertTitle>
          <AlertDescription>
            {prompt.message && <p>{prompt.message}</p>}
            <p>Connect your account to {dynamicSecretName} again to create new leases.</p>
          </AlertDescription>
        </Alert>
      ) : (
        <Alert variant="info">
          <Link2Icon />
          <AlertTitle>Connect your account</AlertTitle>
          <AlertDescription>
            Connect your account to {dynamicSecretName} to get tokens that act as you. You approve
            access at the provider once, then return to Infisical.
          </AlertDescription>
        </Alert>
      )}
      <DialogFooter>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="project"
          size="sm"
          isPending={authorize.isPending || isRedirecting}
          onClick={() => handleConnect().catch(() => undefined)}
        >
          Connect
        </Button>
      </DialogFooter>
    </div>
  );
};
