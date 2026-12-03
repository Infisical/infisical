type TCreateTokenReviewSuccessResponse = {
  authenticated: true;
  user: {
    username: string;
    uid: string;
    groups: string[];
  };
  audiences: string[];
};

type TCreateTokenReviewErrorResponse = {
  error: string;
};

export type TCreateTokenReviewResponse = {
  apiVersion: "authentication.k8s.io/v1";
  kind: "TokenReview";
  spec: {
    token: string;
  };
  status: TCreateTokenReviewSuccessResponse | TCreateTokenReviewErrorResponse;
};
