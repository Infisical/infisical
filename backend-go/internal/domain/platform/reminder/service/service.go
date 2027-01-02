package service

import (
	"context"
	"encoding/json"
	"log/slog"
	"slices"
	"time"

	"github.com/infisical/api/internal/domain/platform/reminder/models"
	"github.com/infisical/api/internal/domain/platform/reminder/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Secret struct {
	ID, OrgID, ProjectID, FolderID, Key, Type string
	Environment, EnvironmentName, Path        string
	Tags                                      []string
	Active                                    bool
}
type SecretReader interface {
	FindSecret(context.Context, string, pgtx.ReadFrom) (*Secret, error)
}
type Permission interface {
	AssertSecret(context.Context, *auth.Identity, *Secret, bool) error
}
type AlertInput struct {
	Secret         *Secret
	Recipients     []string
	Channels       []json.RawMessage
	ProjectMembers bool
}
type PreparedAlert interface {
	Apply(context.Context, *pgtx.Tx) error
}
type Alerts interface {
	Prepare(context.Context, *auth.Identity, AlertInput) (PreparedAlert, error)
	Recipients(context.Context, []string) (map[string][]string, error)
	Delete(context.Context, *pgtx.Tx, []string) error
}
type AlertResources interface {
	ResourceIDs(context.Context, string, int) ([]string, error)
	Transfer(context.Context, *pgtx.Tx, Move, bool) error
	FilterUsers(context.Context, string, string, []string) ([]string, error)
}
type SecretCache interface {
	InvalidateProject(context.Context, string) error
}
type Event struct {
	OrgID, ProjectID, SecretID string
	Note                       *string
	RepeatDays                 *int
	OccurrenceDate             string
}
type Events interface {
	EmitDue(context.Context, *pgtx.Tx, Event) error
}
type Deps struct {
	Store      store.Store
	Tx         pgtx.Runner[store.Store]
	Secrets    SecretReader
	Permission Permission
	Alerts     Alerts
	Resources  AlertResources
	Events     Events
	Cache      SecretCache
	Now        func() time.Time
}
type Service struct {
	deps   Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	d := *deps
	if d.Now == nil {
		d.Now = time.Now
	}
	return &Service{deps: d, logger: logger}
}

type Input struct {
	Schedule       models.ScheduleInput
	ExplicitRepeat bool
	Recipients     []string
	Channels       []json.RawMessage
}
type Prepared struct {
	secret                  *Secret
	schedule                models.Reminder
	keepMessage, keepRepeat bool
	alert                   PreparedAlert
}
type Result struct {
	Reminder   models.Reminder
	Recipients []string
}

func (s *Service) authorize(ctx context.Context, actor *auth.Identity, id string, edit bool) (*Secret, error) {
	secret, err := s.deps.Secrets.FindSecret(ctx, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if secret == nil {
		return nil, errutil.BadRequest("Secret %s not found", id)
	}
	if secret.Path == "" {
		return nil, errutil.NotFound("Folder with id '%s' not found", secret.FolderID)
	}
	if err := s.deps.Permission.AssertSecret(ctx, actor, secret, edit); err != nil {
		return nil, err
	}
	return secret, nil
}

func (s *Service) Prepare(ctx context.Context, actor *auth.Identity, id string, in Input) (*Prepared, error) {
	secret, err := s.authorize(ctx, actor, id, true)
	if err != nil {
		return nil, err
	}
	schedule, err := models.NewSchedule(in.Schedule, s.deps.Now())
	if err != nil {
		return nil, errutil.BadRequest("%s", err)
	}
	alertInput := AlertInput{Secret: secret, Channels: in.Channels}
	if in.Channels == nil {
		requested := make([]string, 0, len(in.Recipients))
		for _, id := range in.Recipients {
			if !slices.Contains(requested, id) {
				requested = append(requested, id)
			}
		}
		alertInput.Recipients, err = s.deps.Resources.FilterUsers(ctx, actor.OrgID.String(), secret.ProjectID, requested)
		if err != nil {
			return nil, err
		}
		if len(requested) > 0 && len(alertInput.Recipients) == 0 {
			return nil, errutil.BadRequest("None of the selected reminder recipients are members of this project. Choose recipients again.")
		}
		alertInput.ProjectMembers = len(alertInput.Recipients) == 0
	}
	alert, err := s.deps.Alerts.Prepare(ctx, actor, alertInput)
	if err != nil {
		return nil, err
	}
	return &Prepared{secret: secret, schedule: schedule, keepMessage: in.Schedule.Message == nil, keepRepeat: !in.ExplicitRepeat && in.Schedule.RepeatDays == nil, alert: alert}, nil
}
func (s *Service) Apply(ctx context.Context, prepared *Prepared, st store.Store, tx *pgtx.Tx) (string, bool, error) {
	if err := prepared.alert.Apply(ctx, tx); err != nil {
		return "", false, err
	}
	return st.Save(ctx, prepared.secret.ID, prepared.schedule, prepared.keepMessage, prepared.keepRepeat)
}
func (s *Service) Create(ctx context.Context, actor *auth.Identity, id string, in Input) error {
	prepared, err := s.Prepare(ctx, actor, id, in)
	if err != nil {
		return err
	}
	if err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		_, _, err := s.Apply(ctx, prepared, st, tx)
		return err
	}); err != nil {
		return err
	}
	return s.deps.Cache.InvalidateProject(ctx, prepared.secret.ProjectID)
}
func (s *Service) Get(ctx context.Context, actor *auth.Identity, id string) (*Result, error) {
	if _, err := s.authorize(ctx, actor, id, false); err != nil {
		return nil, err
	}
	r, err := s.deps.Store.Find(ctx, id)
	if err != nil || r == nil {
		return nil, err
	}
	recipients, err := s.deps.Alerts.Recipients(ctx, []string{id})
	if err != nil {
		return nil, err
	}
	return &Result{Reminder: *r, Recipients: append([]string{}, recipients[id]...)}, nil
}
func (s *Service) Dashboard(ctx context.Context, ids []string) (map[string]Result, error) {
	rows, err := s.deps.Store.List(ctx, ids)
	if err != nil {
		return nil, err
	}
	ids = make([]string, 0, len(rows))
	for _, row := range rows {
		if id := row.Record().SecretID; id != nil {
			ids = append(ids, *id)
		}
	}
	recipients, err := s.deps.Alerts.Recipients(ctx, ids)
	if err != nil {
		return nil, err
	}
	out := make(map[string]Result, len(ids))
	for _, row := range rows {
		if id := row.Record().SecretID; id != nil {
			out[*id] = Result{Reminder: row, Recipients: append([]string{}, recipients[*id]...)}
		}
	}
	return out, nil
}
func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id string) error {
	secret, err := s.authorize(ctx, actor, id, true)
	if err != nil {
		return err
	}
	if err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		return s.DeleteBySecret(ctx, st, tx, id)
	}); err != nil {
		return err
	}
	return s.deps.Cache.InvalidateProject(ctx, secret.ProjectID)
}
func (s *Service) DeleteBySecret(ctx context.Context, st store.Store, tx *pgtx.Tx, id string) error {
	if err := st.DeleteBySecret(ctx, id); err != nil {
		return err
	}
	return s.deps.Alerts.Delete(ctx, tx, []string{id})
}
func (s *Service) Dispatch(ctx context.Context, now time.Time) error {
	from, to := models.DueWindow(now)
	due, err := s.deps.Store.ListDue(ctx, from, to)
	if err != nil {
		return err
	}
	for _, item := range due {
		snapshot := item.Reminder.Record()
		if snapshot.SecretID == nil {
			continue
		}
		err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
			current, err := st.FindForUpdate(ctx, snapshot.ID)
			if err != nil {
				return err
			}
			if current == nil || !current.IsOccurrence(snapshot.NextReminderDate) {
				return nil
			}
			r := current.Record()
			if err := s.deps.Events.EmitDue(ctx, tx, Event{OrgID: item.OrgID, ProjectID: item.ProjectID, SecretID: *snapshot.SecretID, Note: r.Message,
				RepeatDays: r.RepeatDays, OccurrenceDate: r.NextReminderDate.UTC().Format(models.DateLayout)}); err != nil {
				return err
			}
			if next, recurring := current.NextOccurrence(now); recurring {
				return st.Advance(ctx, r.ID, next)
			}
			return st.Delete(ctx, r.ID)
		})
		if err != nil {
			s.logger.ErrorContext(ctx, "Failed to dispatch secret reminder", "reminderId", snapshot.ID, "secretId", *snapshot.SecretID, "error", err)
		}
	}
	return nil
}

func (s *Service) ReapOrphans(ctx context.Context) error {
	const limit = 500
	after := ""
	for reaped := 0; reaped < 20; {
		ids, err := s.deps.Resources.ResourceIDs(ctx, after, limit)
		if err != nil {
			return err
		}
		var orphaned []string
		for _, id := range ids {
			secret, err := s.deps.Secrets.FindSecret(ctx, id, pgtx.Replica)
			if err != nil {
				return err
			}
			if secret == nil {
				orphaned = append(orphaned, id)
			}
		}
		if len(orphaned) > 0 {
			if err := s.deps.Alerts.Delete(ctx, nil, orphaned); err != nil {
				return err
			}
			reaped++
		}
		if len(ids) < limit {
			return nil
		}
		after = ids[len(ids)-1]
	}
	s.logger.WarnContext(ctx, "Stopped reaping orphaned secret reminder alerts after 20 batches")
	return nil
}

type Move struct{ FromSecretID, ToSecretID string }

func (s *Service) MoveReminders(ctx context.Context, st store.Store, tx *pgtx.Tx, moves []Move) error {
	return s.transfer(ctx, st, tx, moves, false)
}

func (s *Service) CopyReminders(ctx context.Context, st store.Store, tx *pgtx.Tx, moves []Move) error {
	return s.transfer(ctx, st, tx, moves, true)
}

func (s *Service) transfer(ctx context.Context, st store.Store, tx *pgtx.Tx, moves []Move, copyAlert bool) error {
	ids := make([]string, 0, len(moves))
	for _, move := range moves {
		ids = append(ids, move.FromSecretID)
	}
	rows, err := st.List(ctx, ids)
	if err != nil {
		return err
	}
	byID := make(map[string]models.Reminder, len(rows))
	for _, row := range rows {
		if id := row.Record().SecretID; id != nil {
			byID[*id] = row
		}
	}
	carried := make([]Move, 0, len(moves))
	destinations := make([]string, 0, len(moves))
	for _, move := range moves {
		if _, ok := byID[move.FromSecretID]; ok {
			carried = append(carried, move)
			destinations = append(destinations, move.ToSecretID)
			if err := st.DeleteBySecret(ctx, move.ToSecretID); err != nil {
				return err
			}
		}
	}
	if len(carried) == 0 {
		return nil
	}
	if err := s.deps.Alerts.Delete(ctx, tx, destinations); err != nil {
		return err
	}
	for _, move := range carried {
		if _, _, err := st.Save(ctx, move.ToSecretID, byID[move.FromSecretID], false, false); err != nil {
			return err
		}
	}
	for _, move := range carried {
		if err := s.deps.Resources.Transfer(ctx, tx, move, copyAlert); err != nil {
			return err
		}
	}
	return nil
}
