package service

import (
	"context"
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/account/models"
	templatemodels "github.com/infisical/api/internal/domain/pam/accounttemplate/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// HeartbeatView is an account's credential health: its template's schedule and the last check's outcome.
type HeartbeatView struct {
	Enabled         bool
	IntervalSeconds *int
	Status          *string
	LastCheckedAt   *time.Time
	LastHealthyAt   *time.Time
	NextCheckAt     *time.Time
	TemplateName    string
	LastMessage     *string
}

func (s *Service) GetHeartbeat(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*HeartbeatView, error) {
	projectID, err := s.deps.Projects.PamProjectID(ctx, actor)
	if err != nil {
		return nil, err
	}
	d, err := s.deps.Store.FindDetail(ctx, id)
	if err != nil {
		return nil, err
	}
	if d == nil || !d.Account.BelongsTo(projectID) {
		return nil, errutil.NotFound("%s", models.NotFoundMessage(id))
	}
	if err := s.deps.Permissions.AssertAccountAccess(ctx, actor, projectID, id, d.Account.FolderID(), ActionReadAccounts); err != nil {
		return nil, err
	}
	state := d.Account.Heartbeat()
	view := &HeartbeatView{Status: state.Status, LastCheckedAt: state.LastCheckedAt, LastHealthyAt: state.LastHealthyAt,
		NextCheckAt: state.NextCheckAt, TemplateName: d.Template.Name}
	if schedule := templatemodels.ParseSettings(d.Template.Settings).Heartbeat; schedule != nil {
		view.Enabled, view.IntervalSeconds = schedule.Enabled, schedule.IntervalSeconds
	}
	if len(state.EncryptedLastCheckMessage) > 0 {
		plain, err := s.deps.Secrets.Decrypt(ctx, projectID, state.EncryptedLastCheckMessage)
		if err != nil {
			return nil, err
		}
		var msg struct {
			Message *string `json:"message"`
		}
		if json.Unmarshal(plain, &msg) == nil {
			view.LastMessage = msg.Message
		}
	}
	return view, nil
}
