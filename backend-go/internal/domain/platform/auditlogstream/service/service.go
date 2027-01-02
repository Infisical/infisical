// Package service administers an organization's audit log streams.
// Spec: backend/src/domains/platform/audit-log-storage/ee/services/audit-log-streams/service.ts.
package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/clients"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/domain/platform/auditlogstream/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Provider is one log stream destination. Credentials are the provider's JSON.
type Provider interface {
	Option() clients.Option
	// ValidateCredentials test-sends to the destination and returns the credentials to store. It
	// fails with a bad request when the destination refuses them or cannot be reached.
	ValidateCredentials(ctx context.Context, credentials json.RawMessage) (json.RawMessage, error)
	// DestinationHost is the host only, for audit events.
	DestinationHost(credentials json.RawMessage) string
}

// MaskRestorer is a provider whose reads mask write-only values: an update sends the masks back and
// this puts the stored values in their place. readStored is called only when the update needs it.
type MaskRestorer interface {
	RestoreMaskedValues(credentials json.RawMessage, readStored func() (json.RawMessage, error)) (json.RawMessage, error)
}

// Cipher seals a stream's credentials under its organization's data key.
type Cipher interface {
	Encrypt(ctx context.Context, orgID uuid.UUID, credentials json.RawMessage) ([]byte, error)
	Decrypt(ctx context.Context, orgID uuid.UUID, encrypted []byte) (json.RawMessage, error)
}

// Plan is what the organization's plan says about log streams. A zero Limit is no cap.
type Plan struct {
	IncludesStreams bool
	Limit           int
}

type PlanReader interface {
	StreamPlan(ctx context.Context, orgID uuid.UUID) (*Plan, error)
}

type Action string

const (
	ActionRead Action = "read"
	ActionEdit Action = "edit"
)

// Access asserts the actor's organization permission on audit log streams.
type Access interface {
	AssertStreams(ctx context.Context, actor *auth.Identity, action Action) error
}

// ActivityPolicy decides who may route PAM session activity to a stream.
type ActivityPolicy interface {
	AssertCanConfigure(ctx context.Context, actor *auth.Identity) error
}

type Deps struct {
	Tx        pgtx.Runner[store.Store]
	Store     store.Store
	Providers map[models.Provider]Provider
	Cipher    Cipher
	Plan      PlanReader
	Access    Access
	Activity  ActivityPolicy
	Now       func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

// View is a stream with its credentials decrypted. Handlers mask the write-only ones.
type View struct {
	Stream      *models.Stream
	Credentials json.RawMessage
}

// Changed is a changed stream and its destination's host for the audit log.
type Changed struct {
	View
	DestinationHost string
}

func streamNotFound(id uuid.UUID) error {
	return errutil.NotFound("Audit Log Stream with ID '%s' not found", id)
}

type CreateInput struct {
	Provider    models.Provider
	Credentials json.RawMessage
	// Filters is nil for every product's logs and no session activity.
	Filters models.Filters
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in *CreateInput) (*Changed, error) {
	plan, err := s.assertPlanIncludesStreams(ctx, actor.OrgID, "create")
	if err != nil {
		return nil, err
	}
	if err := s.deps.Access.AssertStreams(ctx, actor, ActionEdit); err != nil {
		return nil, err
	}
	if in.Filters.ReceivesSessionActivity() {
		if err := s.deps.Activity.AssertCanConfigure(ctx, actor); err != nil {
			return nil, err
		}
	}
	streams, err := s.deps.Store.ListByOrg(ctx, actor.OrgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if plan.Limit > 0 && len(streams)+1 > plan.Limit {
		return nil, errutil.BadRequest("Failed to create Audit Log Stream: Plan limit reached. Contact Infisical to increase quota.")
	}

	provider := s.deps.Providers[in.Provider]
	validated, err := provider.ValidateCredentials(ctx, in.Credentials)
	if err != nil {
		return nil, err
	}
	encrypted, err := s.deps.Cipher.Encrypt(ctx, actor.OrgID, validated)
	if err != nil {
		return nil, err
	}
	var created *models.Stream
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, streams store.Store, _ *pgtx.Tx) error {
		created, err = streams.Insert(ctx, models.NewStream(&models.NewStreamInput{
			OrgID: actor.OrgID, Provider: in.Provider, EncryptedCredentials: encrypted, Filters: in.Filters, Now: s.deps.Now(),
		}))
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.changed(created, validated), nil
}

type UpdateInput struct {
	ID          uuid.UUID
	Provider    models.Provider
	Credentials json.RawMessage
	// Mode is empty to keep the stream's mode.
	Mode models.Mode
	// Filters is nil to keep the stored filters; empty Filters clear them.
	Filters *models.Filters
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, in *UpdateInput) (*Changed, error) {
	if _, err := s.assertPlanIncludesStreams(ctx, actor.OrgID, "update"); err != nil {
		return nil, err
	}
	// From the primary, since a replica that has not seen session activity turned on would skip
	// the policy check.
	stream, err := s.deps.Store.FindByID(ctx, in.ID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if stream == nil {
		return nil, streamNotFound(in.ID)
	}
	if err := s.assertAccess(ctx, actor, stream, ActionEdit); err != nil {
		return nil, err
	}
	checkedActivityPolicy := stream.Filters().ReceivesSessionActivity() || (in.Filters != nil && in.Filters.ReceivesSessionActivity())
	if checkedActivityPolicy {
		if err := s.deps.Activity.AssertCanConfigure(ctx, actor); err != nil {
			return nil, err
		}
	}
	if err := stream.AssertProvider(in.Provider); err != nil {
		return nil, err
	}
	if err := stream.AssertModeChange(in.Mode); err != nil {
		return nil, err
	}

	provider := s.deps.Providers[in.Provider]
	credentials := in.Credentials
	if restorer, ok := provider.(MaskRestorer); ok {
		credentials, err = restorer.RestoreMaskedValues(credentials, func() (json.RawMessage, error) {
			return s.deps.Cipher.Decrypt(ctx, stream.OrgID(), stream.EncryptedCredentials())
		})
		if err != nil {
			return nil, err
		}
	}
	validated, err := provider.ValidateCredentials(ctx, credentials)
	if err != nil {
		return nil, err
	}
	encrypted, err := s.deps.Cipher.Encrypt(ctx, stream.OrgID(), validated)
	if err != nil {
		return nil, err
	}

	var updated *models.Stream
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, streams store.Store, _ *pgtx.Tx) error {
		// Re-checked under the row lock, so session activity turned on during the credential test
		// never reaches a destination the policy did not approve.
		current, err := streams.FindByIDForUpdate(ctx, in.ID)
		if err != nil {
			return err
		}
		if current == nil {
			return streamNotFound(in.ID)
		}
		if !checkedActivityPolicy && current.Filters().ReceivesSessionActivity() {
			return errutil.Conflict("PAM session activity was turned on for this log stream while you were updating it. Reload the stream and try again.")
		}
		updated, err = streams.Update(ctx, current.Reconfigure(&models.Change{EncryptedCredentials: encrypted, Mode: in.Mode, Filters: in.Filters}))
		if err != nil {
			return err
		}
		if updated == nil {
			return streamNotFound(in.ID)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return s.changed(updated, validated), nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID, provider models.Provider) (*Changed, error) {
	stream, err := s.deps.Store.FindByID(ctx, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if stream == nil {
		return nil, streamNotFound(id)
	}
	if err := s.assertAccess(ctx, actor, stream, ActionEdit); err != nil {
		return nil, err
	}
	if err := stream.AssertProvider(provider); err != nil {
		return nil, err
	}
	var deleted *models.Stream
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, streams store.Store, _ *pgtx.Tx) error {
		deleted, err = streams.DeleteByID(ctx, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, streamNotFound(id)
	}
	credentials, err := s.deps.Cipher.Decrypt(ctx, deleted.OrgID(), deleted.EncryptedCredentials())
	if err != nil {
		return nil, err
	}
	return s.changed(deleted, credentials), nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID, provider models.Provider) (*View, error) {
	stream, err := s.deps.Store.FindByID(ctx, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if stream == nil {
		return nil, errutil.NotFound("Audit log stream with ID '%s' not found", id)
	}
	if err := s.assertAccess(ctx, actor, stream, ActionRead); err != nil {
		return nil, err
	}
	if err := stream.AssertProvider(provider); err != nil {
		return nil, err
	}
	return s.view(ctx, stream)
}

func (s *Service) List(ctx context.Context, actor *auth.Identity) ([]*View, error) {
	if err := s.deps.Access.AssertStreams(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	streams, err := s.deps.Store.ListByOrg(ctx, actor.OrgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	views := make([]*View, 0, len(streams))
	for _, stream := range streams {
		view, err := s.view(ctx, stream)
		if err != nil {
			return nil, err
		}
		views = append(views, view)
	}
	return views, nil
}

// ProviderOptions lists the providers a stream can be created for, by name.
func (s *Service) ProviderOptions() []clients.Option {
	options := make([]clients.Option, 0, len(s.deps.Providers))
	for _, provider := range s.deps.Providers {
		options = append(options, provider.Option())
	}
	slices.SortFunc(options, func(a, b clients.Option) int { return strings.Compare(a.Name, b.Name) })
	return options
}

func (s *Service) assertPlanIncludesStreams(ctx context.Context, orgID uuid.UUID, action string) (*Plan, error) {
	plan, err := s.deps.Plan.StreamPlan(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if !plan.IncludesStreams {
		return nil, errutil.BadRequest("Failed to %s Audit Log Stream: Plan restriction. Upgrade plan to continue.", action)
	}
	return plan, nil
}

// assertAccess checks the actor's permission in the stream's organization: a stream of another
// organization is refused, as the TS org permission lookup refuses an actor outside the org.
func (s *Service) assertAccess(ctx context.Context, actor *auth.Identity, stream *models.Stream, action Action) error {
	if stream.OrgID() != actor.OrgID {
		return errutil.Forbidden("You are not a member of this organization").WithName("ForbiddenRequestError")
	}
	return s.deps.Access.AssertStreams(ctx, actor, action)
}

func (s *Service) view(ctx context.Context, stream *models.Stream) (*View, error) {
	credentials, err := s.deps.Cipher.Decrypt(ctx, stream.OrgID(), stream.EncryptedCredentials())
	if err != nil {
		return nil, err
	}
	return &View{Stream: stream, Credentials: credentials}, nil
}

func (s *Service) changed(stream *models.Stream, credentials json.RawMessage) *Changed {
	return &Changed{
		View:            View{Stream: stream, Credentials: credentials},
		DestinationHost: s.deps.Providers[stream.Provider()].DestinationHost(credentials),
	}
}
