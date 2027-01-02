package service

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"time"
	"unicode/utf16"

	"github.com/infisical/api/internal/domain/platform/reminder/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type AlertProvider struct {
	secrets     SecretReader
	permissions Permission
	siteURL     string
}

func NewAlertProvider(secrets SecretReader, permissions Permission, siteURL string) *AlertProvider {
	return &AlertProvider{secrets: secrets, permissions: permissions, siteURL: siteURL}
}

type Target struct {
	Secret         *Secret
	Note           *string
	RepeatDays     *int
	OccurrenceDate string
}

func (t Target) ID() string { return t.Secret.ID + ":" + t.OccurrenceDate }

type Field struct{ Label, Value string }
type Item struct {
	ID, Title string
	Fields    []Field
}
type Payload struct {
	EventKey, EventLabel, WebhookType, ResourceKind, ResourceOwnerKind, Severity string
	Summary, Condition                                                           string
	Items                                                                        []Item
}

func scheduleLabel(days *int) string {
	if days == nil {
		return "One time"
	}
	if *days == 1 {
		return "Every day"
	}
	return "Every " + strconv.Itoa(*days) + " days"
}
func (p *AlertProvider) BuildPayload(targets []Target) Payload {
	payload := Payload{EventKey: models.DueEvent, EventLabel: "Reminder", WebhookType: "com.infisical.secret.reminder.due",
		ResourceKind: "Secret", ResourceOwnerKind: "Secret", Severity: "info", Summary: "Secret reminder", Items: make([]Item, 0, len(targets))}
	if len(targets) > 0 {
		payload.Summary = fmt.Sprintf("Reminder for secret '%s' in %s", targets[0].Secret.Key, targets[0].Secret.EnvironmentName)
		payload.Condition = scheduleLabel(targets[0].RepeatDays)
	}
	for _, target := range targets {
		due, err := time.Parse(models.DateLayout, target.OccurrenceDate)
		date := "Invalid Date"
		if err == nil {
			date = due.Format("January 2, 2006")
		}
		fields := []Field{{"Environment", target.Secret.EnvironmentName}, {"Path", target.Secret.Path}, {"Schedule", scheduleLabel(target.RepeatDays)}, {"Due", date}}
		if target.Note != nil && *target.Note != "" {
			fields = append(fields, Field{"Note", *target.Note})
		}
		payload.Items = append(payload.Items, Item{ID: target.ID(), Title: target.Secret.Key, Fields: fields})
	}
	return payload
}

var utcDate = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)

func (p *AlertProvider) FindTargets(ctx context.Context, eventType, orgID, projectID string, ids []string, data json.RawMessage) ([]Target, error) {
	targets := []Target{}
	if eventType != models.DueEvent {
		return targets, nil
	}
	var payload struct {
		Note           *string `json:"note"`
		RepeatDays     *int    `json:"repeatDays"`
		OccurrenceDate string  `json:"occurrenceDate"`
	}
	if err := json.Unmarshal(data, &payload); err != nil || !utcDate.MatchString(payload.OccurrenceDate) ||
		(payload.RepeatDays != nil && *payload.RepeatDays < 1) || (payload.Note != nil && len(utf16.Encode([]rune(*payload.Note))) > 1024) {
		return nil, errutil.BadRequest("Invalid payload for %s", models.DueEvent)
	}
	for _, id := range ids {
		secret, err := p.secrets.FindSecret(ctx, id, pgtx.Primary)
		if err != nil {
			return nil, err
		}
		if secret != nil && secret.Active && secret.Path != "" && secret.OrgID == orgID && secret.ProjectID == projectID && secret.Type == "shared" {
			targets = append(targets, Target{Secret: secret, Note: payload.Note, RepeatDays: payload.RepeatDays, OccurrenceDate: payload.OccurrenceDate})
		}
	}
	return targets, nil
}
func (p *AlertProvider) loadInScope(ctx context.Context, orgID, projectID, id string) (*Secret, error) {
	if projectID == "" {
		return nil, errutil.BadRequest("Secret reminders must be managed within a project")
	}
	if id == "" {
		return nil, errutil.BadRequest("Secret reminders can only be managed for a single secret")
	}
	secret, err := p.secrets.FindSecret(ctx, id, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if secret == nil || !secret.Active || secret.Path == "" || secret.OrgID != orgID || secret.ProjectID != projectID {
		return nil, errutil.NotFound("Secret with ID '%s' not found in this project", id)
	}
	if secret.Type != "shared" {
		return nil, errutil.BadRequest("Reminders can only be set on shared secrets")
	}
	return secret, nil
}
func (p *AlertProvider) AssertResourceInScope(ctx context.Context, orgID, projectID, id string) error {
	_, err := p.loadInScope(ctx, orgID, projectID, id)
	return err
}
func (p *AlertProvider) AssertPermission(ctx context.Context, actor *auth.Identity, orgID, projectID, id string, edit bool) error {
	secret, err := p.loadInScope(ctx, orgID, projectID, id)
	if err != nil {
		return err
	}
	return p.permissions.AssertSecret(ctx, actor, secret, edit)
}
func (p *AlertProvider) ResourceNames(ctx context.Context, orgID string, ids []string) (map[string]string, error) {
	out := map[string]string{}
	for _, id := range ids {
		secret, err := p.secrets.FindSecret(ctx, id, pgtx.Primary)
		if err != nil {
			return nil, err
		}
		if secret != nil && secret.OrgID == orgID {
			out[secret.ID] = secret.Key
		}
	}
	return out, nil
}
func (p *AlertProvider) ViewURL(ctx context.Context, orgID, projectID, id string) (string, error) {
	base := p.siteURL + "/organizations/" + orgID + "/projects/secret-management/" + projectID + "/overview"
	if id == "" {
		return base, nil
	}
	secret, err := p.secrets.FindSecret(ctx, id, pgtx.Primary)
	if err != nil {
		return "", err
	}
	if secret == nil || !secret.Active || secret.Path == "" || secret.OrgID != orgID || secret.ProjectID != projectID {
		return base, nil
	}
	environments, err := json.Marshal([]string{secret.Environment})
	if err != nil {
		return "", err
	}
	return base + "?secretPath=" + url.QueryEscape(secret.Path) + "&environments=" + url.QueryEscape(string(environments)) + "&search=" + url.QueryEscape(secret.Key), nil
}
