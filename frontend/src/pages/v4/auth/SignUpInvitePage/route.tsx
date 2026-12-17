import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";
import { zodValidator } from "@tanstack/zod-adapter";

import {
  acceptSignupInvite,
  SignupInvitePageQueryParamsSchema
} from "@app/helpers/authRouteGuards";

import { SignUpInvitePage } from "./SignUpInvitePage";

export const Route = createFileRoute("/_v4-auth/signupinvite")({
  validateSearch: zodValidator(SignupInvitePageQueryParamsSchema.partial()),
  beforeLoad: async ({ context, search }) => {
    if (context.authPreview) {
      return {
        inviteEmail: "ada@acme.dev",
        inviteOrganizationName: "Acme Corp",
        error: context.authPreview === "invalid" ? "This invitation link is invalid." : undefined
      };
    }
    return (
      acceptSignupInvite({ context, search: SignupInvitePageQueryParamsSchema.parse(search) })
    );
  },
  staticData: { readiness: "full" },
  component: SignUpInvitePage,
  pendingComponent: lazyRouteComponent(() => import("../../V4PageLoader"), "V4PageLoader"),
  errorComponent: lazyRouteComponent(() => import("../../V4ErrorPage"), "V4ErrorPage")
});
