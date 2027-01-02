package handler

import (
	"encoding/json"
	"time"

	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
	"github.com/infisical/api/internal/domain/certificates/pkialert/service"
)

type filterRule struct {
	Field    string `json:"field" enum:"profile_name,common_name,san,include_cas"`
	Operator string `json:"operator" enum:"equals,matches,contains,starts_with,ends_with"`
	Value    any    `json:"value"`
}

type notificationConfig struct {
	EnableDailyNotification bool `json:"enableDailyNotification"`
}

type channel struct {
	ID          string         `json:"id"`
	ChannelType string         `json:"channelType" enum:"email,webhook,slack,pagerduty"`
	Config      map[string]any `json:"config"`
	Enabled     bool           `json:"enabled"`
	CreatedAt   time.Time      `json:"createdAt"`
	UpdatedAt   time.Time      `json:"updatedAt"`
}

type lastRun struct {
	Timestamp time.Time `json:"timestamp"`
	Status    string    `json:"status" enum:"success,failed"`
	Error     *string   `json:"error"`
}

type alert struct {
	ID                 string              `json:"id"`
	Name               string              `json:"name"`
	Description        *string             `json:"description"`
	EventType          string              `json:"eventType" enum:"expiration,renewal,issuance,revocation"`
	AlertBefore        string              `json:"alertBefore"`
	Filters            []filterRule        `json:"filters"`
	Enabled            bool                `json:"enabled"`
	ProjectID          string              `json:"projectId"`
	ApplicationID      *string             `json:"applicationId"`
	NotificationConfig *notificationConfig `json:"notificationConfig"`
	Channels           []channel           `json:"channels"`
	CreatedAt          time.Time           `json:"createdAt"`
	UpdatedAt          time.Time           `json:"updatedAt"`
}

type certificate struct {
	ID             string    `json:"id"`
	SerialNumber   string    `json:"serialNumber"`
	CommonName     string    `json:"commonName"`
	SAN            []string  `json:"san"`
	ProfileName    *string   `json:"profileName"`
	EnrollmentType *string   `json:"enrollmentType"`
	NotBefore      time.Time `json:"notBefore"`
	NotAfter       time.Time `json:"notAfter"`
	Status         string    `json:"status"`
}

func toFilters(rules []models.FilterRule) []filterRule {
	out := make([]filterRule, 0, len(rules))
	for _, r := range rules {
		f := filterRule{Field: string(r.Field), Operator: string(r.Operator)}
		switch {
		case r.Value.Str != nil:
			f.Value = *r.Value.Str
		case r.Value.List != nil:
			f.Value = r.Value.List
		case r.Value.Bool != nil:
			f.Value = *r.Value.Bool
		}
		out = append(out, f)
	}
	return out
}

// channelConfig is the stored configuration as the API shows it: a webhook's signing secret is replaced by
// whether one is set.
func channelConfig(kind models.ChannelType, raw []byte) map[string]any {
	cfg := map[string]any{}
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &cfg)
	}
	if kind != models.ChannelWebhook {
		return cfg
	}
	secret, _ := cfg["signingSecret"].(string)
	url, _ := cfg["url"].(string)
	return map[string]any{"url": url, "hasSigningSecret": secret != ""}
}

func toAlert(v *service.View) alert {
	rec := v.Alert.Record()
	out := alert{
		ID: rec.ID.String(), Name: rec.Name, Description: rec.Description, EventType: string(rec.EventType),
		Filters: toFilters(rec.Filters), Enabled: v.Alert.Enabled(), ProjectID: rec.ProjectID,
		Channels: make([]channel, 0, len(v.Channels)), CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
	}
	if rec.AlertBefore != nil {
		out.AlertBefore = *rec.AlertBefore
	}
	if rec.ApplicationID != nil {
		id := rec.ApplicationID.String()
		out.ApplicationID = &id
	}
	if rec.NotificationConfig != nil {
		out.NotificationConfig = &notificationConfig{EnableDailyNotification: rec.NotificationConfig.EnableDailyNotification}
	}
	for _, c := range v.Channels {
		out.Channels = append(out.Channels, channel{
			ID: c.Channel.ID.String(), ChannelType: string(c.Channel.Type), Config: channelConfig(c.Channel.Type, c.Config),
			Enabled: c.Channel.Enabled, CreatedAt: c.Channel.CreatedAt, UpdatedAt: c.Channel.UpdatedAt,
		})
	}
	return out
}

// listedAlert is an alert in a v2 list: it adds the last run.
type listedAlert struct {
	alert
	LastRun *lastRun `json:"lastRun"`
}

// listedAlertV1 is an alert in a v1 list, whose schema has no projectId.
type listedAlertV1 struct {
	listedAlert
	ProjectID *struct{} `json:"projectId,omitempty"`
}

func toLastRun(v *service.View) *lastRun {
	run := v.Alert.LastRun()
	if run == nil {
		return nil
	}
	return &lastRun{Timestamp: run.TriggeredAt, Status: string(run.Status()), Error: run.NotificationError}
}

func toCertificates(in []models.MatchedCertificate) []certificate {
	out := make([]certificate, 0, len(in))
	for _, c := range in {
		origin := string(c.EnrollmentType)
		out = append(out, certificate{
			ID: c.ID.String(), SerialNumber: c.SerialNumber, CommonName: c.CommonName, SAN: c.SAN,
			ProfileName: c.ProfileName, EnrollmentType: &origin, NotBefore: c.NotBefore, NotAfter: c.NotAfter, Status: c.Status,
		})
	}
	return out
}
