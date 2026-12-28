export const octopusDeployErrorMessage = (data: unknown) =>
  (data as { error: { ErrorMessage: string } } | undefined)?.error?.ErrorMessage;
