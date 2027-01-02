package handler

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/domain/platform/alerting/service"
	"github.com/infisical/api/internal/platform/errutil"
)

type recipient struct {
	Type models.PrincipalType `json:"principalType" validate:"required,oneof=user group email project-members project-admins approvers"`
	ID   string               `json:"principalId"`
}
type channel struct {
	ID         string             `json:"id,omitempty" validate:"omitempty,uuid"`
	Name       string             `json:"name" validate:"required,max=255"`
	Type       models.ChannelType `json:"channelType" validate:"required,oneof=email slack slack-app webhook pagerduty microsoft-teams incident-io"`
	Enabled    *bool              `json:"enabled,omitempty"`
	Config     json.RawMessage    `json:"config,omitempty"`
	Recipients []recipient        `json:"recipients,omitempty"`
}
type createReq struct {
	Body struct {
		Name         string          `json:"name" validate:"required,max=255"`
		Description  json.RawMessage `json:"description,omitempty"`
		ResourceType string          `json:"resourceType" validate:"required"`
		ResourceID   *string         `json:"resourceId,omitempty" validate:"omitempty,uuid"`
		ProjectID    *string         `json:"projectId,omitempty"`
		EventType    string          `json:"eventType" validate:"required"`
		Condition    json.RawMessage `json:"condition,omitempty"`
		Enabled      *bool           `json:"enabled,omitempty"`
		Channels     []channel       `json:"channels" validate:"required,min=1,max=10,dive"`
	}
}
type updateReq struct {
	ID   string `path:"alertId" validate:"uuid"`
	Body struct {
		Name        *string         `json:"name,omitempty" validate:"omitempty,min=1,max=255"`
		Description json.RawMessage `json:"description,omitempty"`
		Condition   json.RawMessage `json:"condition,omitempty"`
		Enabled     *bool           `json:"enabled,omitempty"`
		Channels    []channel       `json:"channels,omitempty" validate:"omitnil,min=1,max=10,dive"`
	}
}
type listReq struct {
	ResourceType string  `query:"resourceType"`
	ResourceID   *string `query:"resourceId" validate:"omitempty,uuid"`
	ProjectID    *string `query:"projectId"`
	Enabled      *string `query:"enabled" validate:"omitempty,oneof=true false"`
}
type alertReq struct {
	ID string `path:"alertId" validate:"uuid"`
}
type countReq struct {
	ID string `path:"id" validate:"uuid"`
}
type testReq struct {
	Body struct {
		ResourceType string             `json:"resourceType" validate:"required"`
		ResourceID   *string            `json:"resourceId,omitempty" validate:"omitempty,uuid"`
		ProjectID    *string            `json:"projectId,omitempty"`
		AlertID      string             `json:"alertId,omitempty" validate:"omitempty,uuid"`
		ChannelID    string             `json:"channelId,omitempty" validate:"omitempty,uuid"`
		Type         models.ChannelType `json:"channelType" validate:"required,oneof=email slack slack-app webhook pagerduty microsoft-teams incident-io"`
		Config       json.RawMessage    `json:"config,omitempty"`
		Recipients   []recipient        `json:"recipients,omitempty"`
		Description  json.RawMessage    `json:"description,omitempty"`
	}
}

func trimField(value *string, maxLength int, path string) error {
	if value == nil {
		return nil
	}
	*value = strings.TrimSpace(*value)
	if len(utf16.Encode([]rune(*value))) < 1 || len(utf16.Encode([]rune(*value))) > maxLength {
		return errutil.Invalid("Invalid string length", path)
	}
	return nil
}

func description(raw json.RawMessage, nullable bool) (**string, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var value *string
	if json.Unmarshal(raw, &value) != nil || (value == nil && !nullable) {
		return nil, errutil.Invalid("Expected string", "description")
	}
	if value != nil && len(utf16.Encode([]rune(*value))) > 1000 {
		return nil, errutil.Invalid("String must contain at most 1000 character(s)", "description")
	}
	return &value, nil
}

func channelInput(c channel, path []any) (service.ChannelInput, error) {
	in := service.ChannelInput{ID: c.ID, Name: &c.Name, Type: c.Type, Enabled: c.Enabled}
	if len(c.Config) != 0 {
		if err := json.Unmarshal(c.Config, &in.Config); err != nil || in.Config == nil {
			return in, errutil.Invalid("Expected object", append(path, "config")...)
		}
		var compact bytes.Buffer
		if err := json.Compact(&compact, c.Config); err != nil || len(utf16.Encode([]rune(compact.String()))) > 8192 {
			return in, errutil.Invalid("Channel config is too large", append(path, "config")...)
		}
	}
	if c.Recipients == nil {
		return in, nil
	}
	if len(c.Recipients) > models.MaxRecipientsPerChannel {
		return in, errutil.Invalid("Too many recipients", append(path, "recipients")...)
	}
	in.Recipients = make([]models.Recipient, 0, len(c.Recipients))
	for i, r := range c.Recipients {
		id := strings.TrimSpace(r.ID)
		if id == "" || len(utf16.Encode([]rune(id))) > 255 {
			return in, errutil.Invalid("Invalid string length", append(path, "recipients", i, "principalId")...)
		}
		switch r.Type {
		case models.PrincipalUser, models.PrincipalGroup, models.PrincipalEmail, models.PrincipalProjectMembers, models.PrincipalProjectAdmins, models.PrincipalApprovers:
		default:
			return in, errutil.Invalid("Invalid principal type", append(path, "recipients", i, "principalType")...)
		}
		in.Recipients = append(in.Recipients, models.Recipient{Type: r.Type, ID: id})
	}
	return in, nil
}

func channelInputs(channels []channel, creating bool) ([]service.ChannelInput, error) {
	if channels == nil {
		return nil, nil
	}
	result := make([]service.ChannelInput, 0, len(channels))
	for i, c := range channels {
		if creating {
			c.ID = ""
		}
		v, err := channelInput(c, []any{"channels", i})
		if err != nil {
			return nil, err
		}
		if creating && v.Config == nil {
			v.Config = service.Config{}
		}
		result = append(result, v)
	}
	return result, nil
}

type recipientView struct {
	Type models.PrincipalType `json:"principalType"`
	ID   string               `json:"principalId"`
}
type channelView struct {
	ID         string             `json:"id"`
	Name       string             `json:"name"`
	Type       models.ChannelType `json:"channelType"`
	Enabled    bool               `json:"enabled"`
	Config     service.Config     `json:"config"`
	Recipients []recipientView    `json:"recipients"`
}
type lastRun struct {
	Timestamp time.Time        `json:"timestamp"`
	Status    models.RunStatus `json:"status"`
}
type filter struct {
	ID   string  `json:"id"`
	Name *string `json:"name"`
}
type alertView struct {
	ID           string               `json:"id"`
	Name         string               `json:"name"`
	Description  *string              `json:"description"`
	ResourceType string               `json:"resourceType"`
	ResourceID   *string              `json:"resourceId"`
	EventType    string               `json:"eventType"`
	TriggerType  models.TriggerType   `json:"triggerType"`
	Condition    json.RawMessage      `json:"condition"`
	Enabled      bool                 `json:"enabled"`
	OrgID        string               `json:"orgId"`
	ProjectID    *string              `json:"projectId"`
	ResourceName **string             `json:"resourceName,omitempty"`
	Filters      *map[string][]filter `json:"filters,omitempty"`
	Channels     []channelView        `json:"channels"`
	LastRun      **lastRun            `json:"lastRun,omitempty"`
	CreatedAt    time.Time            `json:"createdAt"`
	UpdatedAt    time.Time            `json:"updatedAt"`
}

func view(a *service.AlertView) alertView {
	v := alertView{ID: a.ID, Name: a.Name, Description: a.Description, ResourceType: a.ResourceType, ResourceID: a.ResourceID, EventType: a.EventType, TriggerType: a.TriggerType, Condition: a.Condition, Enabled: a.Enabled, OrgID: a.OrgID, ProjectID: a.ProjectID, CreatedAt: a.CreatedAt.UTC().Truncate(time.Millisecond), UpdatedAt: a.UpdatedAt.UTC().Truncate(time.Millisecond), Channels: make([]channelView, 0, len(a.Channels))}
	if a.HasResourceNames {
		v.ResourceName = &a.ResourceName
	}
	if a.HasLastRun {
		var run *lastRun
		if a.LastRun != nil && a.LastRun.TriggeredAt != nil {
			run = &lastRun{Timestamp: a.LastRun.TriggeredAt.UTC().Truncate(time.Millisecond), Status: a.LastRun.Status}
		}
		v.LastRun = &run
	}
	if a.Filters != nil {
		filters := make(map[string][]filter, len(a.Filters))
		for name, values := range a.Filters {
			list := make([]filter, 0, len(values))
			for _, f := range values {
				list = append(list, filter{ID: f.ID, Name: f.Name})
			}
			filters[name] = list
		}
		v.Filters = &filters
	}
	for _, c := range a.Channels {
		item := channelView{ID: c.ID, Name: c.Name, Type: c.Type, Enabled: c.Enabled, Config: c.Config, Recipients: make([]recipientView, 0, len(c.Recipients))}
		if item.Config == nil {
			item.Config = service.Config{}
		}
		for _, r := range c.Recipients {
			item.Recipients = append(item.Recipients, recipientView{Type: r.Type, ID: r.ID})
		}
		v.Channels = append(v.Channels, item)
	}
	return v
}

type alertRes struct {
	Alert alertView `json:"alert"`
}
type listRes struct {
	Alerts []alertView `json:"alerts"`
}
type deletedID struct {
	ID string `json:"id"`
}
type deleteRes struct {
	Alert deletedID `json:"alert"`
}
type countRes struct {
	AlertCount int `json:"alertCount"`
}
type testRes struct {
	Success     bool   `json:"success"`
	DeliveredTo int    `json:"deliveredTo,omitempty"`
	Error       string `json:"error,omitempty"`
}
