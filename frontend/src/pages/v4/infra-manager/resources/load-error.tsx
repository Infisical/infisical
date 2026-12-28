import { Alert } from "@infisical/cipher/ui/alert";

export const InfraLoadError = ({ message }: { message?: string | null }) =>
  message ? (
    <Alert tone="bad" title="Couldn't load this project's infrastructure data">
      {message}
    </Alert>
  ) : null;
