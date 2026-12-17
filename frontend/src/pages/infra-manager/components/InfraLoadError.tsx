import { Alert, AlertDescription, AlertTitle } from "@app/components/v3";

export const InfraLoadError = ({ message }: { message?: string | null }) =>
  message ? (
    <Alert variant="danger">
      <AlertTitle>Couldn&apos;t load this project&apos;s infrastructure data</AlertTitle>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  ) : null;
