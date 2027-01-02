// Package service holds the HSM connector business rules.
// Spec: backend/src/services/hsm-connector/hsm-connector-service.ts.
package service

import (
	"context"
	"errors"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/hsmconnector/models"
	"github.com/infisical/api/internal/domain/certificates/hsmconnector/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is a project permission action on the hsm-connectors subject.
type Action string

const (
	ActionRead   Action = "read-hsm-connectors"
	ActionCreate Action = "create-hsm-connectors"
	ActionEdit   Action = "edit-hsm-connectors"
	ActionDelete Action = "delete-hsm-connectors"
	ActionTest   Action = "test-hsm-connectors"
	ActionAttach Action = "attach-hsm-connectors"
)

// Permission is what this service needs from the project permission engine.
type Permission interface {
	// AssertConnectors returns a Forbidden error unless actor may perform action on the project's HSM connectors.
	AssertConnectors(ctx context.Context, actor *auth.Identity, projectID string, action Action) error
	// AssertReadCertificates returns a Forbidden error unless actor may read the project's certificates.
	AssertReadCertificates(ctx context.Context, actor *auth.Identity, projectID string) error
	CanReadCertificateAuthorities(ctx context.Context, actor *auth.Identity, projectID string) (bool, error)
}

// Plan reports whether the organization's plan includes HSM support.
type Plan interface {
	HasHsm(ctx context.Context, orgID uuid.UUID) (bool, error)
}

// Gateways answers who owns a gateway or pool. An absent gateway or pool has a nil organization.
type Gateways interface {
	GatewayOrg(ctx context.Context, gatewayID uuid.UUID) (*uuid.UUID, error)
	PoolOrg(ctx context.Context, poolID uuid.UUID) (*uuid.UUID, error)
	// AssertIndividualGatewayAllowed applies the organization's policy on attaching a single gateway
	// rather than a pool. previousGatewayID is the gateway the resource already uses, if any.
	AssertIndividualGatewayAllowed(ctx context.Context, orgID, gatewayID uuid.UUID, previousGatewayID *uuid.UUID) error
}

// Route is the gateway or pool a PKCS#11 request travels through.
type Route struct {
	GatewayID     *uuid.UUID
	GatewayPoolID *uuid.UUID
}

var (
	// ErrGatewayTooOld is returned by Hsm.FindKeys when the gateway does not know the request.
	ErrGatewayTooOld = errors.New("gateway does not support this PKCS#11 request")
	// ErrTooManyKeys is returned by Hsm.FindKeys when the slot has more keys with the label than the gateway returns.
	ErrTooManyKeys = errors.New("too many keys have the label")
)

// Hsm reaches the HSM through the gateways.
type Hsm interface {
	// TestRoundTrip logs in to the slot through every gateway of the route and reports each outcome.
	TestRoundTrip(ctx context.Context, route Route, credentials models.Credentials) (*models.TestResult, error)
	// FindKeys lists the private keys in the slot that have exactly this label, sorted by key ID.
	FindKeys(ctx context.Context, route Route, credentials models.Credentials, label models.KeyLabel) ([]models.Key, error)
}

// CredentialVault encrypts connector credentials with the project's data key.
type CredentialVault interface {
	Seal(ctx context.Context, projectID string, plaintext []byte) ([]byte, error)
	Open(ctx context.Context, projectID string, sealed []byte) ([]byte, error)
}

type Stores struct {
	Connectors store.Store
}

type Deps struct {
	Store       store.Store
	Tx          pgtx.Runner[Stores]
	Permission  Permission
	Plan        Plan
	Gateways    Gateways
	Hsm         Hsm
	Credentials CredentialVault
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "hsm-connector")), deps: deps}
}

// View is a connector with the parts of its credentials that are safe to show.
type View struct {
	Connector     *models.Connector
	SlotLabel     string
	KeyNamePrefix *string
}

func view(connector *models.Connector, credentials models.Credentials) *View {
	return &View{Connector: connector, SlotLabel: credentials.SlotLabel, KeyNamePrefix: credentials.KeyNamePrefix}
}

func notFound(id uuid.UUID) error { return errutil.NotFound("HSM Connector %s not found.", id) }

// assertAccess checks the plan first and the permission second, as TS does, so an unlicensed org sees the
// upgrade message rather than a 403.
func (s *Service) assertAccess(ctx context.Context, actor *auth.Identity, projectID string, action Action) error {
	licensed, err := s.deps.Plan.HasHsm(ctx, actor.OrgID)
	if err != nil {
		return err
	}
	if !licensed {
		return errutil.BadRequest("Your plan does not include HSM support. Please upgrade to use HSM Connectors.")
	}
	return s.deps.Permission.AssertConnectors(ctx, actor, projectID, action)
}

func (s *Service) assertRouteInOrg(ctx context.Context, orgID uuid.UUID, gatewayID, poolID, previousGatewayID *uuid.UUID) error {
	if gatewayID != nil {
		owner, err := s.deps.Gateways.GatewayOrg(ctx, *gatewayID)
		if err != nil {
			return err
		}
		if owner == nil || *owner != orgID {
			return errutil.NotFound("Gateway %s not found.", *gatewayID)
		}
		if err := s.deps.Gateways.AssertIndividualGatewayAllowed(ctx, orgID, *gatewayID, previousGatewayID); err != nil {
			return err
		}
	}
	if poolID != nil {
		owner, err := s.deps.Gateways.PoolOrg(ctx, *poolID)
		if err != nil {
			return err
		}
		if owner == nil || *owner != orgID {
			return errutil.NotFound("Gateway pool %s not found.", *poolID)
		}
	}
	return nil
}

func (s *Service) assertRoundTrip(ctx context.Context, route Route, credentials models.Credentials) error {
	result, err := s.deps.Hsm.TestRoundTrip(ctx, route, credentials)
	if err != nil {
		return err
	}
	if result.OK {
		return nil
	}
	if failed := result.FirstFailure(); failed != nil {
		return errutil.BadRequest("Test round trip failed (%s): %s", failed.ErrorCode, failed.ErrorMessage)
	}
	return errutil.BadRequest("Test round trip against the HSM failed.")
}

func (s *Service) seal(ctx context.Context, projectID string, credentials models.Credentials) ([]byte, error) {
	plaintext, err := credentials.Plaintext()
	if err != nil {
		return nil, errutil.InternalServer("Failed to encrypt the HSM Connector credentials").WithErrf("hsmconnector.seal: %w", err)
	}
	return s.deps.Credentials.Seal(ctx, projectID, plaintext)
}

func (s *Service) open(ctx context.Context, connector *models.Connector) (models.Credentials, error) {
	plaintext, err := s.deps.Credentials.Open(ctx, connector.ProjectID(), connector.EncryptedCredentials())
	if err != nil {
		return models.Credentials{}, err
	}
	return models.CredentialsFromPlaintext(plaintext)
}

type CreateInput struct {
	ProjectID     string
	Name          string
	Description   *string
	GatewayID     *uuid.UUID
	GatewayPoolID *uuid.UUID
	SlotLabel     string
	Pin           string
	KeyNamePrefix *string
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*View, error) {
	if err := s.assertAccess(ctx, actor, in.ProjectID, ActionCreate); err != nil {
		return nil, err
	}
	if !models.CheckRoute(in.GatewayID, in.GatewayPoolID) {
		return nil, errutil.BadRequest("Exactly one of gatewayId or gatewayPoolId must be set.")
	}
	if err := s.assertRouteInOrg(ctx, actor.OrgID, in.GatewayID, in.GatewayPoolID, nil); err != nil {
		return nil, err
	}
	credentials, err := models.NewCredentials(in.SlotLabel, in.Pin, in.KeyNamePrefix)
	if err != nil {
		return nil, err
	}
	if err := s.assertRoundTrip(ctx, Route{GatewayID: in.GatewayID, GatewayPoolID: in.GatewayPoolID}, credentials); err != nil {
		return nil, err
	}
	sealed, err := s.seal(ctx, in.ProjectID, credentials)
	if err != nil {
		return nil, err
	}
	connector, err := models.New(models.NewInput{
		Name: in.Name, Description: in.Description, ProjectID: in.ProjectID,
		GatewayID: in.GatewayID, GatewayPoolID: in.GatewayPoolID, EncryptedCredentials: sealed,
	})
	if err != nil {
		return nil, err
	}
	created, err := s.deps.Store.Create(ctx, connector)
	if errors.Is(err, store.ErrNameTaken) {
		return nil, errutil.BadRequest("An HSM Connector named %q already exists.", in.Name)
	}
	if err != nil {
		return nil, err
	}
	return view(created, credentials), nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, projectID string) ([]*View, error) {
	if err := s.assertAccess(ctx, actor, projectID, ActionRead); err != nil {
		return nil, err
	}
	connectors, err := s.deps.Store.ListByProject(ctx, projectID)
	if err != nil {
		return nil, err
	}
	views := make([]*View, len(connectors))
	for i, connector := range connectors {
		credentials, err := s.open(ctx, connector)
		if err != nil {
			return nil, err
		}
		views[i] = view(connector, credentials)
	}
	return views, nil
}

// load finds the connector and then checks the action on its project: an unknown ID is a 404 for everyone.
func (s *Service) load(ctx context.Context, actor *auth.Identity, id uuid.UUID, action Action) (*models.Connector, error) {
	connector, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if connector == nil {
		return nil, notFound(id)
	}
	if err := s.assertAccess(ctx, actor, connector.ProjectID(), action); err != nil {
		return nil, err
	}
	return connector, nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*View, error) {
	connector, err := s.load(ctx, actor, id, ActionRead)
	if err != nil {
		return nil, err
	}
	credentials, err := s.open(ctx, connector)
	if err != nil {
		return nil, err
	}
	return view(connector, credentials), nil
}

type UpdateInput struct {
	ID            uuid.UUID
	Name          *string
	Description   *string
	GatewayID     *uuid.UUID
	GatewayPoolID *uuid.UUID
	// Credentials is nil when the request has no credentials object; an empty patch still re-tests the HSM.
	Credentials *models.CredentialsPatch
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*View, error) {
	connector, err := s.load(ctx, actor, in.ID, ActionEdit)
	if err != nil {
		return nil, err
	}

	routeRequested := in.GatewayID != nil || in.GatewayPoolID != nil
	nextGatewayID, nextPoolID := connector.RouteAfter(in.GatewayID, in.GatewayPoolID)
	if !models.CheckRoute(nextGatewayID, nextPoolID) {
		return nil, errutil.BadRequest("Exactly one of gatewayId or gatewayPoolId must be set after update.")
	}
	if routeRequested {
		if err := s.assertRouteInOrg(ctx, actor.OrgID, nextGatewayID, nextPoolID, connector.GatewayID()); err != nil {
			return nil, err
		}
	}
	// The stored PIN was entered for the old gateway; it must not be replayed to a different one.
	pinSupplied := in.Credentials != nil && in.Credentials.Pin != nil && *in.Credentials.Pin != ""
	if !connector.RoutesThrough(nextGatewayID, nextPoolID) && !pinSupplied {
		return nil, errutil.BadRequest("PIN must be re-supplied when changing the Gateway or Gateway Pool of an HSM Connector. Include the new pin in the request body.")
	}

	credentials, err := s.open(ctx, connector)
	if err != nil {
		return nil, err
	}
	if in.Credentials != nil {
		if credentials, err = credentials.With(*in.Credentials); err != nil {
			return nil, err
		}
	}
	if routeRequested || in.Credentials != nil {
		if err := s.assertRoundTrip(ctx, Route{GatewayID: nextGatewayID, GatewayPoolID: nextPoolID}, credentials); err != nil {
			return nil, err
		}
	}

	if err := connector.Reroute(nextGatewayID, nextPoolID); err != nil {
		return nil, err
	}
	if in.Name != nil {
		connector.Rename(*in.Name)
	}
	if in.Description != nil {
		connector.Describe(*in.Description)
	}
	if in.Credentials != nil {
		sealed, err := s.seal(ctx, connector.ProjectID(), credentials)
		if err != nil {
			return nil, err
		}
		connector.ReplaceCredentials(sealed)
	}
	saved, err := s.deps.Store.Save(ctx, connector)
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, notFound(in.ID)
	}
	return view(saved, credentials), nil
}

// Delete removes a connector nothing uses any more. Soft-deleted certificates do not keep it alive: their
// reference is cleared in the same transaction.
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Connector, error) {
	connector, err := s.load(ctx, actor, id, ActionDelete)
	if err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		certificates, err := st.Connectors.CountCertificates(ctx, id)
		if err != nil {
			return err
		}
		authorities, err := st.Connectors.CountCertificateAuthorities(ctx, id)
		if err != nil {
			return err
		}
		if certificates > 0 {
			return errutil.BadRequest("HSM Connector is in use by %d certificate(s). Open the connector to see the linked certificates panel and re-issue or retire them first.", certificates)
		}
		if authorities > 0 {
			return errutil.BadRequest("HSM Connector is in use by %d certificate authority(ies). Delete or migrate those CAs before removing this connector.", authorities)
		}
		if err := st.Connectors.DetachDeletedCertificates(ctx, id); err != nil {
			return err
		}
		err = st.Connectors.Delete(ctx, id)
		if errors.Is(err, store.ErrInUse) {
			return errutil.BadRequest("HSM Connector is in use by a certificate or certificate authority. Re-issue or retire them, or delete/migrate the CAs, before removing this connector.")
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return connector, nil
}

func (s *Service) ListLinkedResources(ctx context.Context, actor *auth.Identity, id uuid.UUID, offset, limit int) (*models.LinkedResources, error) {
	connector, err := s.load(ctx, actor, id, ActionRead)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertReadCertificates(ctx, actor, connector.ProjectID()); err != nil {
		return nil, err
	}
	includeAuthorities, err := s.deps.Permission.CanReadCertificateAuthorities(ctx, actor, connector.ProjectID())
	if err != nil {
		return nil, err
	}
	return s.deps.Store.ListLinkedResources(ctx, id, store.LinkedResourcesFilter{
		Offset: offset, Limit: limit, IncludeCertificateAuthorities: includeAuthorities,
	})
}

// Test runs the login round trip with the stored credentials. It returns the connector too, for the audit log.
func (s *Service) Test(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Connector, *models.TestResult, error) {
	connector, err := s.load(ctx, actor, id, ActionTest)
	if err != nil {
		return nil, nil, err
	}
	credentials, err := s.open(ctx, connector)
	if err != nil {
		return nil, nil, err
	}
	result, err := s.deps.Hsm.TestRoundTrip(ctx, Route{GatewayID: connector.GatewayID(), GatewayPoolID: connector.GatewayPoolID()}, credentials)
	if err != nil {
		return nil, nil, err
	}
	return connector, result, nil
}

// ListKeys checks the permission on the project the request names before it looks the connector up, so a
// connector of another project is a 404 only for callers who may attach connectors here.
func (s *Service) ListKeys(ctx context.Context, actor *auth.Identity, id uuid.UUID, projectID string, label models.KeyLabel) ([]models.Key, error) {
	connector, err := s.AssertAttachable(ctx, actor, id, projectID)
	if err != nil {
		return nil, err
	}
	credentials, err := s.open(ctx, connector)
	if err != nil {
		return nil, err
	}
	keys, err := s.deps.Hsm.FindKeys(ctx, Route{GatewayID: connector.GatewayID(), GatewayPoolID: connector.GatewayPoolID()}, credentials, label)
	switch {
	case errors.Is(err, ErrGatewayTooOld):
		return nil, errutil.BadRequest("The HSM Connector's gateway is too old to look up keys. Update the gateway to the latest version.")
	case errors.Is(err, ErrTooManyKeys):
		return nil, errutil.BadRequest("Too many private keys in the HSM Connector's slot have the label '%s'. Give the keys unique labels.", label)
	case err != nil:
		return nil, err
	}
	return keys, nil
}

// AssertAttachable is what a certificate or certificate authority calls before it starts using a connector.
func (s *Service) AssertAttachable(ctx context.Context, actor *auth.Identity, id uuid.UUID, projectID string) (*models.Connector, error) {
	if err := s.assertAccess(ctx, actor, projectID, ActionAttach); err != nil {
		return nil, err
	}
	connector, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if connector == nil || !connector.BelongsTo(projectID) {
		return nil, notFound(id)
	}
	return connector, nil
}
