// Package service holds the PAM account template use cases. Spec:
// backend/src/ee/services/pam-account-template/pam-account-template-service.ts.
package service

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/accounttemplate/models"
	"github.com/infisical/api/internal/domain/pam/accounttemplate/store"
	"github.com/infisical/api/internal/domain/pam/accounttype"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/limits"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// LimitTemplatesPerOrg is the plan's cap on templates across an org tree.
const LimitTemplatesPerOrg = "pamAccountTemplatesPerOrg"

// Projects resolves the org's PAM project, the one project holding every PAM template.
type Projects interface {
	PamProjectID(ctx context.Context, actor *auth.Identity) (string, error)
}

// Membership checks the actor's PAM product membership.
type Membership interface {
	// AssertMember refuses an actor with no membership in the PAM project.
	AssertMember(ctx context.Context, actor *auth.Identity, projectID string) error
	// IsProductAdmin asserts membership and reports whether the actor holds the PAM admin role.
	IsProductAdmin(ctx context.Context, actor *auth.Identity, projectID string) (bool, error)
}

// Limits returns the org's resource caps.
type Limits interface {
	Resources(ctx context.Context, orgID uuid.UUID) limits.Limits
}

// Attachments validates the gateway, gateway pool and recording connection a template binds.
type Attachments interface {
	ValidateGateway(ctx context.Context, actor *auth.Identity, gatewayID, gatewayPoolID, previousGatewayID *uuid.UUID) error
	ValidateRecordingConnection(ctx context.Context, actor *auth.Identity, connectionID *uuid.UUID) error
	// ValidateRecordingStorage checks external recording storage is reachable with the connection and
	// returns the CORS probe URL the browser checks, or nil for database storage.
	ValidateRecordingStorage(ctx context.Context, actor *auth.Identity, connectionID *uuid.UUID, settings json.RawMessage) (*string, error)
}

// Policies validates policy values for an account type. previous is the template's current policies on update.
type Policies interface {
	Validate(ctx context.Context, actor *auth.Identity, t accounttype.Type, policies, previous json.RawMessage) (json.RawMessage, error)
	Defaults(t accounttype.Type) json.RawMessage
}

// Stores is what an update writes in one transaction.
type Stores struct{ Templates store.Store }

type Deps struct {
	Store       store.Store
	Tx          pgtx.Runner[Stores]
	Projects    Projects
	Membership  Membership
	Limits      Limits
	Attachments Attachments
	Policies    Policies
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

// Detail is a template with its account count and rotation impact.
type Detail struct {
	Template       *models.Template
	AccountCount   int
	RotationImpact models.RotationImpact
}

// Written is a created or updated template with the CORS probe URL for its recording storage.
type Written struct {
	Template     *models.Template
	CorsProbeURL *string
}

func (s *Service) assertAdmin(ctx context.Context, actor *auth.Identity, projectID string) error {
	admin, err := s.deps.Membership.IsProductAdmin(ctx, actor, projectID)
	if err != nil {
		return err
	}
	if !admin {
		return errutil.Forbidden("Only PAM product admins can perform this action")
	}
	return nil
}

func (s *Service) find(ctx context.Context, projectID string, id uuid.UUID) (*models.Template, error) {
	t, err := s.deps.Store.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if t == nil || !t.BelongsTo(projectID) {
		return nil, errutil.NotFound("%s", models.NotFoundMessage(id))
	}
	return t, nil
}

// List hides templates of types this build does not know.
func (s *Service) List(ctx context.Context, actor *auth.Identity, f store.Filter) ([]store.ListItem, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Membership.AssertMember(ctx, actor, projectID); err != nil {
		return nil, err
	}
	items, err := s.deps.Store.ListByProject(ctx, projectID, f)
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(items, func(i store.ListItem) bool {
		_, known := accounttype.Parse(string(i.Template.Type()))
		return !known
	}), nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*Detail, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Membership.AssertMember(ctx, actor, projectID); err != nil {
		return nil, err
	}
	t, err := s.find(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	stats, err := s.deps.Store.Stats(ctx, id)
	if err != nil {
		return nil, err
	}
	return &Detail{Template: t, AccountCount: stats.AccountCount, RotationImpact: t.Impact(stats)}, nil
}

type CreateInput struct {
	Name                  string
	Description           *string
	Type                  accounttype.Type
	Policies              json.RawMessage
	Settings              json.RawMessage
	GatewayID             *uuid.UUID
	GatewayPoolID         *uuid.UUID
	RecordingConnectionID *uuid.UUID
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in *CreateInput) (*Written, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor)
	if err != nil {
		return nil, err
	}
	if err := s.assertAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	caps := s.deps.Limits.Resources(ctx, actor.OrgID)
	if _, capped := caps.Max(LimitTemplatesPerOrg); capped {
		used, err := s.deps.Store.CountInOrgTree(ctx, actor.RootOrgID)
		if err != nil {
			return nil, err
		}
		if err := caps.AssertWithin(limits.Check{Limit: LimitTemplatesPerOrg, Used: used, Describe: func(max int) string {
			return "Your organization already has the maximum of " + itoa(max) +
				" PAM account templates. Delete templates you no longer use before creating another."
		}}); err != nil {
			return nil, err
		}
	}
	if err := s.deps.Attachments.ValidateGateway(ctx, actor, in.GatewayID, in.GatewayPoolID, nil); err != nil {
		return nil, err
	}
	if err := s.deps.Attachments.ValidateRecordingConnection(ctx, actor, in.RecordingConnectionID); err != nil {
		return nil, err
	}
	policies := in.Policies
	if policies == nil {
		policies = s.deps.Policies.Defaults(in.Type)
	}
	validated, err := s.deps.Policies.Validate(ctx, actor, in.Type, policies, nil)
	if err != nil {
		return nil, err
	}
	if err := models.ValidateSettings(in.Type, in.Settings); err != nil {
		return nil, err
	}
	probe, err := s.deps.Attachments.ValidateRecordingStorage(ctx, actor, in.RecordingConnectionID, in.Settings)
	if err != nil {
		return nil, err
	}
	t, err := models.New(&models.NewInput{
		ProjectID: projectID, Name: in.Name, Description: in.Description, Type: in.Type, Policies: validated,
		Settings: in.Settings, GatewayID: in.GatewayID, GatewayPoolID: in.GatewayPoolID,
		RecordingConnectionID: in.RecordingConnectionID,
	})
	if err != nil {
		return nil, err
	}
	created, err := s.deps.Store.Create(ctx, t)
	if errors.Is(err, store.ErrNameTaken) {
		return nil, errutil.BadRequest("%s", models.NameTakenMessage(in.Name))
	}
	if err != nil {
		return nil, err
	}
	return &Written{Template: created, CorsProbeURL: probe}, nil
}

type UpdateInput struct {
	ID     uuid.UUID
	Change models.Change
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, in *UpdateInput) (*Written, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor)
	if err != nil {
		return nil, err
	}
	if err := s.assertAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	existing, err := s.find(ctx, projectID, in.ID)
	if err != nil {
		return nil, err
	}
	c := in.Change
	if err := s.deps.Attachments.ValidateGateway(ctx, actor, deref(c.GatewayID), deref(c.GatewayPoolID), existing.GatewayID()); err != nil {
		return nil, err
	}
	if err := s.deps.Attachments.ValidateRecordingConnection(ctx, actor, deref(c.RecordingConnectionID)); err != nil {
		return nil, err
	}
	if c.Policies != nil {
		if c.Policies, err = s.deps.Policies.Validate(ctx, actor, existing.Type(), c.Policies, existing.Policies()); err != nil {
			return nil, err
		}
	}
	if err := models.ValidateSettings(existing.Type(), c.Settings); err != nil {
		return nil, err
	}
	rec := existing.Record()
	next := models.Restore(&rec)
	if err := next.Apply(&c); err != nil {
		return nil, err
	}
	if backend := next.Settings().RecordingStorageBackend; backend.External() {
		apps, err := s.deps.Store.RecordingOverrideApps(ctx, in.ID)
		if err != nil {
			return nil, err
		}
		if err := models.AssertOverridesCompatible(backend, apps); err != nil {
			return nil, err
		}
	}
	probe, err := s.deps.Attachments.ValidateRecordingStorage(ctx, actor, next.RecordingConnectionID(), next.RawSettings())
	if err != nil {
		return nil, err
	}

	var saved *models.Template
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		if saved, err = st.Templates.Save(ctx, next); err != nil {
			return err
		}
		if saved == nil {
			return errutil.NotFound("%s", models.NotFoundMessage(in.ID))
		}
		if c.Settings == nil {
			return nil
		}
		oldSettings, newSettings := existing.Settings(), saved.Settings()
		rescheduleRotations := newSettings.Rotation != nil &&
			(oldSettings.Rotation == nil || !equalInt(oldSettings.Rotation.Interval(), newSettings.Rotation.Interval()))
		if err := st.Templates.RescheduleRotations(ctx, in.ID, rescheduleRotations); err != nil {
			return err
		}
		rescheduleHeartbeats := !equalInt(oldSettings.Heartbeat.Interval(), newSettings.Heartbeat.Interval())
		return st.Templates.RescheduleHeartbeats(ctx, in.ID, rescheduleHeartbeats)
	})
	if errors.Is(err, store.ErrNameTaken) {
		return nil, errutil.BadRequest("%s", models.NameTakenMessage(derefString(c.Name)))
	}
	if err != nil {
		return nil, err
	}
	return &Written{Template: saved, CorsProbeURL: probe}, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Template, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor)
	if err != nil {
		return nil, err
	}
	if err := s.assertAdmin(ctx, actor, projectID); err != nil {
		return nil, err
	}
	existing, err := s.find(ctx, projectID, id)
	if err != nil {
		return nil, err
	}
	stats, err := s.deps.Store.Stats(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := existing.InUse(stats.AccountCount); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Store.Delete(ctx, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, errutil.NotFound("%s", models.NotFoundMessage(id))
	}
	return deleted, nil
}
