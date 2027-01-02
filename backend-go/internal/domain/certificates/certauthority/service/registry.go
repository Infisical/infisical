package service

import (
	"context"
	"encoding/json"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// ExternalCreate is the generic part of creating an external CA; Configuration is the provider's
// request body field, still undecoded.
type ExternalCreate struct {
	ProjectID           string
	Name                string
	Status              models.Status
	HasDeleteProtection bool
	Configuration       json.RawMessage
}

type ExternalUpdate struct {
	Name                *string
	Status              *models.Status
	HasDeleteProtection *bool
	Configuration       json.RawMessage
}

// Provider is one external CA type. The ca-external unit registers one per type.
type Provider interface {
	Create(ctx context.Context, actor *auth.Identity, in ExternalCreate) (*models.CA, error)
	Update(ctx context.Context, actor *auth.Identity, ca *models.CA, in ExternalUpdate) (*models.CA, error)
	// Configuration is the CA's "configuration" object in API responses.
	Configuration(ctx context.Context, ca *models.CA) (any, error)
}

// Registry maps external CA types to their providers.
type Registry struct {
	providers map[models.Type]Provider
}

func NewRegistry() *Registry { return &Registry{providers: map[models.Type]Provider{}} }

// Register installs the provider for t; registering internal or a type twice is a programming error.
func (r *Registry) Register(t models.Type, p Provider) {
	if t == models.TypeInternal || !t.Valid() {
		panic("certauthority: cannot register a provider for CA type " + string(t))
	}
	if _, dup := r.providers[t]; dup {
		panic("certauthority: provider already registered for CA type " + string(t))
	}
	r.providers[t] = p
}

func (r *Registry) provider(t models.Type) (Provider, error) {
	p, ok := r.providers[t]
	if !ok {
		return nil, errutil.NotImplemented("Certificate authorities of type '%s' are not available in this server yet", t)
	}
	return p, nil
}
