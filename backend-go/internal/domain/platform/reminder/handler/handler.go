package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/infisical/api/internal/domain/platform/reminder/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const maxChannels = 10

type Reminders interface {
	Create(context.Context, *auth.Identity, string, service.Input) error
	Get(context.Context, *auth.Identity, string) (*service.Result, error)
	Delete(context.Context, *auth.Identity, string) error
}
type Recorder interface {
	Audit(context.Context, *auth.Identity, audit.EventType, map[string]any)
	Created(context.Context, *auth.Identity, map[string]any)
}
type Handler struct {
	service  Reminders
	recorder Recorder
}

func New(s Reminders, r Recorder) *Handler { return &Handler{service: s, recorder: r} }

type secretRequest struct {
	SecretID string `path:"secretId" validate:"uuid"`
}
type recipient struct {
	PrincipalType string  `json:"principalType" validate:"oneof=user group email project-members project-admins approvers" enum:"user,group,email,project-members,project-admins,approvers"`
	PrincipalID   *string `json:"principalId" validate:"required"`
}
type channel struct {
	ID          *string        `json:"id,omitempty" validate:"omitempty,uuid"`
	Name        string         `json:"name" validate:"required,max=255"`
	ChannelType string         `json:"channelType" validate:"oneof=email slack slack-app webhook pagerduty microsoft-teams incident-io" enum:"email,slack,slack-app,webhook,pagerduty,microsoft-teams,incident-io"`
	Config      map[string]any `json:"config,omitempty"`
	Enabled     *bool          `json:"enabled,omitempty"`
	Recipients  []recipient    `json:"recipients,omitempty" validate:"max=20,dive"`
}
type createRequest struct {
	SecretID string `path:"secretId" validate:"uuid"`
	Body     struct {
		Message    *string         `json:"message"`
		RepeatDays json.RawMessage `json:"repeatDays"`
		NextDate   *string         `json:"nextReminderDate"`
		FromDate   *string         `json:"fromDate"`
		Recipients []string        `json:"recipients" validate:"max=200,dive,uuid"`
		Channels   []channel       `json:"channels" validate:"omitempty,min=1,max=10,dive"`
	}
	input service.Input
}
type messageResponse struct {
	Message string `json:"message"`
}
type reminderResponse struct {
	Reminder *reminderJSON `json:"reminder"`
}
type reminderJSON struct {
	ID         string   `json:"id"`
	SecretID   *string  `json:"secretId"`
	Message    *string  `json:"message"`
	RepeatDays *int     `json:"repeatDays"`
	NextDate   string   `json:"nextReminderDate"`
	FromDate   *string  `json:"fromDate"`
	CreatedAt  string   `json:"createdAt"`
	UpdatedAt  string   `json:"updatedAt"`
	Recipients []string `json:"recipients"`
}

func iso(d time.Time) string { return d.UTC().Format("2006-01-02T15:04:05.000Z") }
func toJSON(result *service.Result) *reminderJSON {
	if result == nil {
		return nil
	}
	r := result.Reminder.Record()
	var from *string
	if r.FromDate != nil {
		s := iso(*r.FromDate)
		from = &s
	}
	return &reminderJSON{ID: r.ID, SecretID: r.SecretID, Message: r.Message, RepeatDays: r.RepeatDays, NextDate: iso(r.NextReminderDate), FromDate: from,
		CreatedAt: iso(r.CreatedAt), UpdatedAt: iso(r.UpdatedAt), Recipients: result.Recipients}
}

func validateCreate(_ context.Context, r *createRequest) error {
	body := &r.Body
	in := &r.input
	if body.Message != nil {
		v := strings.TrimSpace(*body.Message)
		if len(utf16.Encode([]rune(v))) > 1024 {
			return errutil.Invalid("String must contain at most 1024 character(s)", "message")
		}
		in.Schedule.Message = &v
	}
	if len(body.RepeatDays) > 0 {
		in.ExplicitRepeat = true
		if err := json.Unmarshal(body.RepeatDays, &in.Schedule.RepeatDays); err != nil {
			return errutil.Invalid("Expected number", "repeatDays")
		}
		if in.Schedule.RepeatDays != nil && *in.Schedule.RepeatDays < 1 {
			return errutil.Invalid("Number must be greater than or equal to 1", "repeatDays")
		}
	}
	for _, date := range []struct {
		input *string
		out   **time.Time
		name  string
	}{
		{body.NextDate, &in.Schedule.NextDate, "nextReminderDate"}, {body.FromDate, &in.Schedule.FromDate, "fromDate"},
	} {
		if date.input == nil {
			continue
		}
		parsed, err := time.Parse(time.RFC3339Nano, *date.input)
		if err != nil || !strings.HasSuffix(*date.input, "Z") {
			return errutil.Invalid("Invalid datetime", date.name)
		}
		*date.out = &parsed
	}
	if in.Schedule.RepeatDays == nil && in.Schedule.NextDate == nil {
		return errutil.Invalid("At least one of repeatDays or nextReminderDate is required")
	}
	in.Recipients = body.Recipients
	if body.Channels != nil {
		if len(body.Channels) == 0 || len(body.Channels) > maxChannels {
			return errutil.Invalid("Array must contain between 1 and 10 element(s)", "channels")
		}
		in.Channels = make([]json.RawMessage, 0, len(body.Channels))
		for i := range body.Channels {
			ch := &body.Channels[i]
			for j, principal := range ch.Recipients {
				if principal.PrincipalID == nil {
					continue
				}
				id := strings.TrimSpace(*principal.PrincipalID)
				if id == "" || len(utf16.Encode([]rune(id))) > 255 {
					return errutil.Invalid("Invalid principal ID", "channels", i, "recipients", j, "principalId")
				}
				*principal.PrincipalID = id
			}
			if ch.Config != nil {
				data, err := json.Marshal(ch.Config)
				if err != nil {
					return err
				}
				if len(utf16.Encode([]rune(string(data)))) > 8192 {
					return errutil.Invalid("Channel config is too large", "channels", i, "config")
				}
			}
			data, err := json.Marshal(ch)
			if err != nil {
				return err
			}
			in.Channels = append(in.Channels, data)
		}
	}
	return nil
}

func (h *Handler) Register(r *route.Router) {
	modes := route.Auth(auth.AuthModeJWT, auth.AuthModeOAuth)
	route.Register(r, route.Route[createRequest, messageResponse]{
		Method: http.MethodPost, Path: "/{secretId}", OperationID: "createSecretReminder", RateLimit: route.WriteLimit, Auth: modes,
		Validate: validateCreate, Handler: h.create,
	})
	route.Register(r, route.Route[secretRequest, reminderResponse]{
		Method: http.MethodGet, Path: "/{secretId}", OperationID: "getSecretReminder", RateLimit: route.ReadLimit, Auth: modes,
		Handler: h.get,
	})
	route.Register(r, route.Route[secretRequest, messageResponse]{
		Method: http.MethodDelete, Path: "/{secretId}", OperationID: "deleteSecretReminder", RateLimit: route.WriteLimit, Auth: modes,
		Handler: h.delete,
	})
}
func (h *Handler) create(ctx context.Context, r *createRequest) (*messageResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if err := h.service.Create(ctx, actor, r.SecretID, r.input); err != nil {
		return nil, err
	}
	metadata := map[string]any{"secretId": r.SecretID}
	if r.input.Schedule.Message != nil {
		metadata["message"] = *r.input.Schedule.Message
	}
	if r.input.ExplicitRepeat {
		metadata["repeatDays"] = r.input.Schedule.RepeatDays
	}
	if r.Body.NextDate != nil {
		metadata["nextReminderDate"] = *r.Body.NextDate
	}
	if r.Body.Recipients != nil {
		metadata["recipients"] = r.Body.Recipients
	}
	h.recorder.Audit(ctx, actor, audit.EventTypeCreateSecretReminder, metadata)
	props := map[string]any{"secretId": r.SecretID, "hasNote": r.input.Schedule.Message != nil && *r.input.Schedule.Message != "", "isOneTime": r.input.Schedule.RepeatDays == nil}
	if r.input.ExplicitRepeat {
		props["reminderRepeatDays"] = r.input.Schedule.RepeatDays
	}
	h.recorder.Created(ctx, actor, props)
	return &messageResponse{Message: "Successfully created reminder"}, nil
}
func (h *Handler) get(ctx context.Context, r *secretRequest) (*reminderResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	got, err := h.service.Get(ctx, actor, r.SecretID)
	if err != nil {
		return nil, err
	}
	h.recorder.Audit(ctx, actor, audit.EventTypeGetSecretReminder, map[string]any{"secretId": r.SecretID})
	return &reminderResponse{Reminder: toJSON(got)}, nil
}
func (h *Handler) delete(ctx context.Context, r *secretRequest) (*messageResponse, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if err := h.service.Delete(ctx, actor, r.SecretID); err != nil {
		return nil, err
	}
	h.recorder.Audit(ctx, actor, audit.EventTypeDeleteSecretReminder, map[string]any{"secretId": r.SecretID})
	return &messageResponse{Message: "Successfully deleted reminder"}, nil
}
