package server

import (
	"context"

	secretapprovals "github.com/infisical/api/internal/domain/secretsmanager/secretapprovals/handler"
)

// TODO(port): secret-approvals-sharing — secret change policies/requests and access approvals still answer 501.
func init() {
	RegisterDomain(Domain{
		Name:  "secretApprovals",
		Build: func(context.Context, *Wiring) error { return nil },
		Mount: func(w *Wiring) {
			w.Router.Route("/api/v2/secret-approvals", secretapprovals.RegisterSecretApprovalPolicies)
			w.Router.Route("/api/v1/secret-approvals", secretapprovals.RegisterDeprecatedSecretApprovalPolicies)
			w.Router.Route("/api/v1/secret-approval-requests", secretapprovals.RegisterSecretApprovalRequests)
			w.Router.Route("/api/v1/access-approvals/policies", secretapprovals.RegisterAccessApprovalPolicies)
			w.Router.Route("/api/v1/access-approvals/requests", secretapprovals.RegisterAccessApprovalRequests)
		},
	})
}
