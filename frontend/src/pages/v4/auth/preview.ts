import { useRouteContext } from "@tanstack/react-router";

export const useAuthPreview = () =>
  useRouteContext({ from: "/_v4-auth", select: (context) => context.authPreview });
