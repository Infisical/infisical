package handler

import (
	"encoding/json"
	"net/mail"
	"net/url"
	"regexp"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkialert/models"
	"github.com/infisical/api/internal/platform/errutil"
)

var (
	eventTypes     = []string{"expiration", "renewal", "issuance", "revocation"}
	channelTypes   = []string{"email", "webhook", "slack", "pagerduty"}
	filterFields   = []string{"profile_name", "common_name", "san", "include_cas"}
	filterOps      = []string{"equals", "matches", "contains", "starts_with", "ends_with"}
	pagerDutyKeyRe = regexp.MustCompile(`(?i)^[a-f0-9]{32}$`)
)

type filterBody struct {
	Field    string          `json:"field" enum:"profile_name,common_name,san,include_cas"`
	Operator string          `json:"operator" enum:"equals,matches,contains,starts_with,ends_with"`
	Value    json.RawMessage `json:"value"`
}

type channelBody struct {
	ID          *string         `json:"id"`
	ChannelType string          `json:"channelType" enum:"email,webhook,slack,pagerduty"`
	Config      json.RawMessage `json:"config"`
	Enabled     *bool           `json:"enabled"`
}

type notificationConfigBody struct {
	EnableDailyNotification *bool `json:"enableDailyNotification"`
}

// alertBody is the create and update body. Both are validated in full even though neither can succeed
// any more, so a malformed request still gets the 422 the TS schema gives it.
type alertBody struct {
	Name               *string                 `json:"name"`
	Description        *string                 `json:"description"`
	EventType          *string                 `json:"eventType" enum:"expiration,renewal,issuance,revocation"`
	AlertBefore        *string                 `json:"alertBefore"`
	Filters            []filterBody            `json:"filters"`
	Enabled            *bool                   `json:"enabled"`
	NotificationConfig *notificationConfigBody `json:"notificationConfig"`
	Channels           []channelBody           `json:"channels"`
	ProjectID          *string                 `json:"projectId" hidden:"true"`
	ApplicationID      *string                 `json:"applicationId" doc:"Optional Application this alert is scoped to"`
}

func isOneOf(v string, options []string) bool {
	for _, o := range options {
		if v == o {
			return true
		}
	}
	return false
}

func validUUID(s string) bool { _, err := uuid.Parse(s); return err == nil }

func (b alertBody) validate(partial bool) error {
	var issues []errutil.Issue
	if b.Name == nil {
		if !partial {
			issues = append(issues, errutil.Required("string", "name"))
		}
	} else if n := len([]rune(*b.Name)); n < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "", "name"))
	} else if n > models.MaxNameLength {
		issues = append(issues, errutil.TooBig(errutil.SizeString, models.MaxNameLength, "", "name"))
	} else if !models.ValidName(*b.Name) {
		issues = append(issues, errutil.Custom("Must be a valid name (lowercase, numbers, hyphens only)", "name"))
	}
	if b.Description != nil && len([]rune(*b.Description)) > models.MaxDescriptionLength {
		issues = append(issues, errutil.TooBig(errutil.SizeString, models.MaxDescriptionLength, "", "description"))
	}
	if b.EventType == nil {
		if !partial {
			issues = append(issues, errutil.Required("'expiration' | 'renewal' | 'issuance' | 'revocation'", "eventType"))
		}
	} else if !isOneOf(*b.EventType, eventTypes) {
		issues = append(issues, errutil.InvalidEnum(eventTypes, *b.EventType, "eventType"))
	}
	if b.AlertBefore != nil && !models.ValidAlertBefore(*b.AlertBefore) {
		issues = append(issues, errutil.Custom("Must be in format like '30d', '1w', '3m', '1y'", "alertBefore"))
	}
	if b.Filters == nil {
		if !partial {
			issues = append(issues, errutil.Required("array", "filters"))
		}
	} else {
		issues = append(issues, filterIssues(b.Filters, "filters")...)
	}
	if b.Channels == nil {
		if !partial {
			issues = append(issues, errutil.Required("array", "channels"))
		}
	} else {
		issues = append(issues, channelIssues(b.Channels)...)
	}
	if b.ApplicationID != nil && !validUUID(*b.ApplicationID) {
		issues = append(issues, errutil.InvalidString("uuid", "applicationId"))
	}
	if b.ProjectID != nil && !validUUID(*b.ProjectID) {
		issues = append(issues, errutil.InvalidString("uuid", "projectId"))
	}
	return errutil.Issues(issues...)
}

func filterIssues(filters []filterBody, root string) []errutil.Issue {
	var issues []errutil.Issue
	for i, f := range filters {
		if !isOneOf(f.Field, filterFields) {
			issues = append(issues, errutil.InvalidEnum(filterFields, f.Field, root, i, "field"))
		}
		if !isOneOf(f.Operator, filterOps) {
			issues = append(issues, errutil.InvalidEnum(filterOps, f.Operator, root, i, "operator"))
		}
		if _, ok := decodeFilterValue(f.Value); !ok {
			issues = append(issues, errutil.Custom("Invalid input", root, i, "value"))
		}
	}
	return issues
}

func decodeFilterValue(raw json.RawMessage) (models.FilterValue, bool) {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return models.FilterValue{Str: &s}, true
	}
	var list []string
	if json.Unmarshal(raw, &list) == nil && list != nil {
		return models.FilterValue{List: list}, true
	}
	var b bool
	if json.Unmarshal(raw, &b) == nil && (string(raw) == "true" || string(raw) == "false") {
		return models.FilterValue{Bool: &b}, true
	}
	return models.FilterValue{}, false
}

func (f filterBody) rule() models.FilterRule {
	value, _ := decodeFilterValue(f.Value)
	return models.FilterRule{Field: models.FilterField(f.Field), Operator: models.FilterOperator(f.Operator), Value: value}
}

func channelIssues(channels []channelBody) []errutil.Issue {
	var issues []errutil.Issue
	if len(channels) < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeArray, 1, "At least one notification channel is required", "channels"))
	}
	if len(channels) > models.MaxChannels {
		issues = append(issues, errutil.TooBig(errutil.SizeArray, models.MaxChannels, "", "channels"))
	}
	anyEnabled := false
	for i, c := range channels {
		if c.ID != nil && !validUUID(*c.ID) {
			issues = append(issues, errutil.InvalidString("uuid", "channels", i, "id"))
		}
		if !isOneOf(c.ChannelType, channelTypes) {
			issues = append(issues, errutil.InvalidEnum(channelTypes, c.ChannelType, "channels", i, "channelType"))
		}
		if !validChannelConfig(c.Config) {
			issues = append(issues, errutil.Custom("Invalid input", "channels", i, "config"))
		}
		if c.Enabled == nil || *c.Enabled {
			anyEnabled = true
		}
	}
	if len(issues) == 0 && !anyEnabled {
		issues = append(issues, errutil.Custom("At least one notification channel must be enabled", "channels"))
	}
	return issues
}

// validChannelConfig mirrors the TS z.union: a config is valid if it is a valid email, webhook, Slack or
// PagerDuty configuration, whatever the channel type says.
func validChannelConfig(raw json.RawMessage) bool {
	var cfg struct {
		Recipients     []string `json:"recipients"`
		URL            *string  `json:"url"`
		SigningSecret  *string  `json:"signingSecret"`
		WebhookURL     *string  `json:"webhookUrl"`
		IntegrationKey *string  `json:"integrationKey"`
	}
	if json.Unmarshal(raw, &cfg) != nil {
		return false
	}
	if n := len(cfg.Recipients); n >= 1 && n <= models.MaxEmailRecipients {
		ok := true
		for _, r := range cfg.Recipients {
			if _, err := mail.ParseAddress(r); err != nil || strings.ContainsAny(r, " <>") {
				ok = false
			}
		}
		if ok {
			return true
		}
	}
	if cfg.URL != nil && isHTTPSURL(*cfg.URL) && (cfg.SigningSecret == nil || len([]rune(*cfg.SigningSecret)) <= models.MaxSigningSecret) {
		return true
	}
	if cfg.WebhookURL != nil && isHTTPSURL(*cfg.WebhookURL) {
		if u, err := url.Parse(*cfg.WebhookURL); err == nil && u.Hostname() == "hooks.slack.com" {
			return true
		}
	}
	return cfg.IntegrationKey != nil && pagerDutyKeyRe.MatchString(*cfg.IntegrationKey)
}

func isHTTPSURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && u.Scheme != "" && u.Host != "" && strings.HasPrefix(s, "https://")
}

func validateHTTPSURL(s, message string, path ...any) error {
	if u, err := url.Parse(s); err != nil || u.Scheme == "" || u.Host == "" {
		return errutil.Issues(errutil.InvalidString("url", path...), errutil.Custom(message, path...))
	}
	if !strings.HasPrefix(s, "https://") {
		return errutil.Issues(errutil.Custom(message, path...))
	}
	return nil
}

func (r *previewReq) validate() error {
	var issues []errutil.Issue
	issues = append(issues, filterIssues(r.Body.Filters, "filters")...)
	if a := r.Body.AlertBefore; a != nil && !models.ValidAlertBefore(*a) {
		issues = append(issues, errutil.Custom("Must be in format like '30d', '1w', '3m', '1y'", "alertBefore"))
	}
	if l := r.Body.Limit; l != nil && *l < 1 {
		issues = append(issues, errutil.TooSmall(errutil.SizeNumber, 1, "", "limit"))
	} else if l != nil && *l > 100 {
		issues = append(issues, errutil.TooBig(errutil.SizeNumber, 100, "", "limit"))
	}
	if o := r.Body.Offset; o != nil && *o < 0 {
		issues = append(issues, errutil.TooSmall(errutil.SizeNumber, 0, "", "offset"))
	}
	return errutil.Issues(issues...)
}
