package service

import (
	"context"
	"encoding/json"
	"time"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/platform/auth"
)

type Config map[string]any

type ChannelInput struct {
	ID         string
	Name       *string
	Type       models.ChannelType
	Enabled    *bool
	Config     Config
	Recipients []models.Recipient
}

type ChannelView struct {
	ID, Name             string
	Type                 models.ChannelType
	Enabled              bool
	Config               Config
	Recipients           []models.Recipient
	CreatedAt, UpdatedAt time.Time
}

type Recipient struct{ UserID, Email, FirstName string }
type RecipientPolicy struct{ AtOrgScope, AllowEmailAddresses, AllowProjectAdmins, AllowApprovers bool }

type Sender interface {
	Parse(Config) (Config, error)
	SecretFields() []string
	Send(context.Context, SendInput) (SendResult, error)
}
type DestinationChecker interface {
	AssertConfigInScope(context.Context, string, Config) error
	WorkflowIntegrationID(Config) string
}
type SecretReuseChecker interface{ AssertStoredSecretsReusable(Config, Config) error }
type ConfigPermission interface {
	AssertMayUseConfig(context.Context, *auth.Identity, Config, Config) error
}

type Payload struct {
	Alert              PayloadAlert `json:"alert"`
	EventKey           string       `json:"eventKey"`
	EventLabel         string       `json:"eventLabel"`
	WebhookType        string       `json:"webhookType"`
	WebhookSource      string       `json:"webhookSource,omitempty"`
	ResourceKind       string       `json:"resourceKind"`
	ResourceOwnerKind  string       `json:"resourceOwnerKind"`
	Severity           string       `json:"severity"`
	Summary            string       `json:"summary"`
	Items              []Target     `json:"items"`
	ResolvableTargetID string       `json:"resolvableTargetId,omitempty"`
}
type PayloadAlert struct {
	ID           string  `json:"id"`
	Name         string  `json:"name"`
	OrgID        string  `json:"orgId"`
	ProjectID    *string `json:"projectId,omitempty"`
	ResourceType string  `json:"resourceType"`
	ResourceID   *string `json:"resourceId,omitempty"`
	Condition    string  `json:"condition,omitempty"`
	Description  string  `json:"description,omitempty"`
	ViewURL      string  `json:"viewUrl"`
}
type Target struct {
	ID         string         `json:"id"`
	Title      string         `json:"title"`
	Identifier string         `json:"identifier,omitempty"`
	Summary    string         `json:"summary,omitempty"`
	Severity   string         `json:"severity,omitempty"`
	URL        string         `json:"url,omitempty"`
	Fields     []TargetField  `json:"fields,omitempty"`
	Resource   map[string]any `json:"resource,omitempty"`
}
type TargetField struct {
	Label string `json:"label"`
	Value string `json:"value"`
}
type TargetQuery struct {
	Alert      models.AlertRecord
	TargetIDs  []string
	OccurredAt time.Time
	AsOf       time.Time
	EventID    string
	Data       json.RawMessage
	Since      time.Time
	ChannelIDs []string
	Approvers  Approvers
}
type SendInput struct {
	ChannelID string
	AlertID   *string
	models.Scope
	Config     Config
	Payload    Payload
	Recipients []Recipient
}
type SendResult struct {
	Success            bool
	Error              string
	RejectedRecipients []string
	TargetResults      []TargetResult
}
type TargetResult struct {
	ID      string
	Success bool
	Error   string
}

type MessageResolver struct {
	OpeningEvents, ClosingEvents []string
	Resolve                      func(context.Context, models.Scope, []string) (map[string]MessageResolution, error)
}
type MessageResolution struct {
	Outcome            models.MessageOutcome
	ResolvedAt         time.Time
	ActorName, Comment string
}
