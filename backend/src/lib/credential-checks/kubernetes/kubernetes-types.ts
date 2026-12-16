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

// A service account TokenRequest, as the Kubernetes dynamic secret provider posts and reads it.
export type TKubernetesTokenRequest = {
  apiVersion: "authentication.k8s.io/v1";
  kind: "TokenRequest";
  spec: {
    audiences: string[];
    expirationSeconds: number;
  };
  status: {
    token: string;
  };
};
