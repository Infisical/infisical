// Package service holds the gateway domain's business rules: gateways, gateway pools, relays,
// their certificate authorities and the services other domains use to reach a private resource.
package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
)

// Subject is an organization permission subject this domain checks.
type Subject string

const (
	SubjectGateway     Subject = "gateway"
	SubjectGatewayPool Subject = "gateway-pool"
	SubjectRelay       Subject = "relay"
)

// Action is an organization permission action on one of the subjects above.
type Action string

const (
	ActionCreateGateways      Action = "create-gateways"
	ActionListGateways        Action = "list-gateways"
	ActionEditGateways        Action = "edit-gateways"
	ActionDeleteGateways      Action = "delete-gateways"
	ActionAttachGateways      Action = "attach-gateways"
	ActionRevokeGatewayAccess Action = "revoke-gateway-access"

	ActionCreateGatewayPools Action = "create-gateway-pools"
	ActionListGatewayPools   Action = "list-gateway-pools"
	ActionEditGatewayPools   Action = "edit-gateway-pools"
	ActionDeleteGatewayPools Action = "delete-gateway-pools"
	ActionAttachGatewayPools Action = "attach-gateway-pools"

	ActionCreateRelays      Action = "create-relays"
	ActionListRelays        Action = "list-relays"
	ActionEditRelays        Action = "edit-relays"
	ActionDeleteRelays      Action = "delete-relays"
	ActionRevokeRelayAccess Action = "revoke-relay-access"
)

// Permission answers organization permission checks for the actor's organization.
type Permission interface {
	// Assert returns a Forbidden error unless actor may perform action on subject.
	Assert(ctx context.Context, actor *auth.Identity, action Action, subject Subject) error
}

// License reads what the organization's plan allows.
type License interface {
	HasFeature(ctx context.Context, orgID string, feature licensemodels.PlanFeature) bool
	ResourceLimits(ctx context.Context, orgID string) licensemodels.ResourceLimits
}

// PoolUsage lists what is bound to gateway pools. Counts are keyed by pool id.
type PoolUsage interface {
	ListForPool(ctx context.Context, poolID string) (*models.PoolConnectedResources, error)
	ListIacProjectsForPool(ctx context.Context, poolID string) ([]models.ConnectedIacProject, error)
	CountForPools(ctx context.Context, poolIDs []string) (map[string]int, error)
}

// KubernetesReviewer names a resource whose Kubernetes token review is proxied through a gateway or pool.
type KubernetesReviewer struct {
	IsGateway bool
	ID        string
	// Label is the resource kind as error messages name it, such as "KMIP server".
	Label string
}

// KubernetesReviewers is what this domain needs from Resource Auth for its delete guards.
type KubernetesReviewers interface {
	ListThroughPool(ctx context.Context, poolID string) ([]KubernetesReviewer, error)
	ListThroughGateway(ctx context.Context, gatewayID string) ([]KubernetesReviewer, error)
}
