package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	k8s "github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	"github.com/infisical/api/internal/platform/auth"
)

// KubernetesReviewRequest is a login's TokenReview of a presented service account token.
type KubernetesReviewRequest struct {
	IdentityID string
	Target     k8s.Target
	// ReviewerJWT authenticates the review; it is unused when the gateway reviews with its own
	// service account.
	ReviewerJWT              string
	ServiceAccountJWT        string
	AllowedAudience          string
	UseGatewayServiceAccount bool
}

// KubernetesReview is the status of a TokenReview answer. HasStatus is false when the answer
// carried no status object.
type KubernetesReview struct {
	HasStatus     bool
	Error         *string
	Authenticated bool
	Username      string
	Audiences     []string
}

// KubernetesAPI talks to a Kubernetes API server, directly or through a target a gateway built.
type KubernetesAPI interface {
	DirectTarget(kubernetesHost, caCert string, verifyTLSCertificate bool) k8s.Target
	ValidateHostConnectivity(ctx context.Context, target k8s.Target, viaGateway bool) error
	// ValidateTokenReviewerPermissions probes a TokenReview. An empty reviewerJWT through a
	// gateway probes the gateway's own service account.
	ValidateTokenReviewerPermissions(ctx context.Context, target k8s.Target, reviewerJWT string, viaGateway bool) error
	Review(ctx context.Context, in *KubernetesReviewRequest) (*KubernetesReview, error)
}

// KubernetesGatewayAttach asks whether a config may be routed through a gateway or a pool.
type KubernetesGatewayAttach struct {
	OrgID string
	// PreviousGatewayID is the gateway the config already uses; keeping it needs no new grant.
	PreviousGatewayID *uuid.UUID
	// InheritedFrom names the auth template the gateway came from. The template's owner already
	// passed the attach permission, so the actor is not asked for it.
	InheritedFrom string
}

// KubernetesGatewayRoute is where a gateway sends a request. Without a TargetHost the gateway
// answers with its own service account against its in-cluster API server; with one it tunnels
// TCP to that host and the TLS settings apply end to end.
type KubernetesGatewayRoute struct {
	GatewayID            *uuid.UUID
	GatewayPoolID        *uuid.UUID
	TargetHost           string
	TargetPort           int
	CACert               string
	VerifyTLSCertificate bool
}

// KubernetesGateways is what Kubernetes auth needs from the gateway domain.
type KubernetesGateways interface {
	// AssertGatewayAttachable checks the plan, that the gateway exists in the org, the actor's
	// attach permission and the org's gateway policy, in that order.
	AssertGatewayAttachable(ctx context.Context, actor *auth.Identity, gatewayID uuid.UUID, attach KubernetesGatewayAttach) error
	// AssertPoolAttachable checks the plan, the actor's attach permission and that the pool exists.
	AssertPoolAttachable(ctx context.Context, actor *auth.Identity, poolID uuid.UUID, attach KubernetesGatewayAttach) error
	PickHealthyGateway(ctx context.Context, poolID uuid.UUID) (uuid.UUID, error)
	// Target sends through the route's gateway, or through its pool with failover. It never
	// falls back to a direct connection.
	Target(route KubernetesGatewayRoute) k8s.Target
}

// KubernetesTemplate is a Kubernetes auth template's connection settings, decrypted.
type KubernetesTemplate struct {
	ID                   uuid.UUID
	Name                 string
	UpdatedAt            time.Time
	TokenReviewMode      string
	KubernetesHost       string
	CACert               string
	TokenReviewerJWT     string
	VerifyTLSCertificate *bool
	AllowedAudience      string
	RetiredGatewayID     *uuid.UUID
	GatewayID            *uuid.UUID
	GatewayPoolID        *uuid.UUID
}

// KubernetesTemplates reads auth templates (EE).
type KubernetesTemplates interface {
	// ResolveForLink loads a template the actor may link, or refuses.
	ResolveForLink(ctx context.Context, actor *auth.Identity, orgID string, templateID uuid.UUID) (*KubernetesTemplate, error)
	// AssertDirectHostAllowed refuses a template host the platform may not dial directly.
	AssertDirectHostAllowed(ctx context.Context, hostURL string) error
}
