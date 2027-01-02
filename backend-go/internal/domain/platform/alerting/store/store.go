package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/alerting/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Store interface {
	Alerts() Alerts
	Channels() Channels
	History() History
	SlackMessages() SlackMessages
}

type ScopeFilter struct {
	models.Scope
	ResourceType  string
	ResourceID    *string
	ScopeWideOnly bool
	Enabled       *bool
}
type EventScope struct {
	models.Scope
	ResourceType, EventType string
	ResourceID              *string
}
type Selector struct {
	IDs          []string
	ResourceType string
	ResourceIDs  []string
	OrgID        string
	ProjectID    *string
}
type ResourceRecipients struct {
	ResourceType  string
	ResourceIDs   []string
	ChannelType   models.ChannelType
	PrincipalType models.PrincipalType
}
type ResourceRecipient struct{ ResourceID, PrincipalID string }

type Alerts interface {
	Find(context.Context, string, pgtx.ReadFrom) (*models.Alert, error)
	FindForUpdate(context.Context, string) (*models.Alert, error)
	ListEnabledScheduled(context.Context, string, pgtx.ReadFrom) ([]*models.Alert, error)
	ListEnabledForEvent(context.Context, EventScope, pgtx.ReadFrom) ([]*models.Alert, error)
	ListByScope(context.Context, ScopeFilter, pgtx.ReadFrom) ([]*models.Alert, error)
	ListByChannel(context.Context, string, pgtx.ReadFrom) ([]*models.Alert, error)
	FindScopedDuplicate(context.Context, EventScope, pgtx.ReadFrom) (*models.Alert, error)
	CountForResource(context.Context, models.Scope, string, string) (int, error)
	CountInScope(context.Context, models.Scope, []string) (int, error)
	ListBySelector(context.Context, Selector, pgtx.ReadFrom) ([]*models.Alert, error)
	ListByResourceTypeForUpdate(context.Context, string, string) ([]*models.Alert, error)
	ListResourceIDs(context.Context, string, *string, int, pgtx.ReadFrom) ([]string, error)
	ListRecipientsForResources(context.Context, ResourceRecipients, pgtx.ReadFrom) ([]ResourceRecipient, error)
	Create(context.Context, *models.Alert) (*models.Alert, error)
	Save(context.Context, *models.Alert) (*models.Alert, error)
	MoveToResource(context.Context, string, string, string) error
	DeleteByIDs(context.Context, []string) (int, error)
}

type AlertRef struct {
	AlertID   string
	ProjectID *string
}
type PrincipalGroup struct {
	Type models.PrincipalType
	IDs  []string
}
type RecipientKey struct {
	ChannelID string
	models.Recipient
}
type RecipientInScope struct {
	RecipientKey
	models.Scope
}
type RecipientPosition struct{ ChannelID, UserID string }

type Channels interface {
	Find(context.Context, string, pgtx.ReadFrom) (*models.Channel, error)
	ListByAlert(context.Context, string, pgtx.ReadFrom) ([]*models.Channel, error)
	ListByAlerts(context.Context, []string, pgtx.ReadFrom) ([]*models.Channel, error)
	ListByAlertForUpdate(context.Context, string) ([]*models.Channel, error)
	// Count these distinct alerts after excluding projects pending deletion.
	ListAlertsByWorkflowIntegration(context.Context, string, pgtx.ReadFrom) ([]AlertRef, error)
	Create(context.Context, *models.Channel, string) (*models.Channel, error)
	Save(context.Context, *models.Channel) (*models.Channel, error)
	DeleteByIDs(context.Context, []string) error
	ListRecipientsByPrincipals(context.Context, []PrincipalGroup, pgtx.ReadFrom) ([]RecipientInScope, error)
	DeleteRecipients(context.Context, []RecipientKey) error
	DeleteRecipientsByPrincipals(context.Context, PrincipalGroup) error
	ListUserRecipients(context.Context, *RecipientPosition, int, pgtx.ReadFrom) ([]RecipientInScope, error)
}

type TargetDelivery struct{ ChannelID, TargetID string }
type DeliveredTarget struct {
	TargetID                     string
	LastDeliveredAt              *time.Time
	DeliveredOnEveryChannelSince bool
}
type LatestRun struct {
	AlertID     string
	TriggeredAt *time.Time
	Status      models.RunStatus
}
type History interface {
	Create(context.Context, *models.HistoryEntry) error
	ListRecentlyAlertedTargets(context.Context, string, []string, time.Time, pgtx.ReadFrom) ([]TargetDelivery, error)
	ListDeliveredChannelIDsForEvent(context.Context, string, string, pgtx.ReadFrom) ([]string, error)
	ListDeliveredTargets(context.Context, string, []string, []string, time.Time, pgtx.ReadFrom) ([]DeliveredTarget, error)
	ListLatestRuns(context.Context, []string, pgtx.ReadFrom) ([]LatestRun, error)
	DeleteBatchOlderThan(context.Context, time.Time, int) (int, error)
}
type MessageSource struct {
	AlertEnabled, ChannelEnabled, IsMember bool
	ChannelEncryptedConfig                 []byte
	ChannelProjectID                       *string
}
type MessageWithSource struct {
	Message *models.SlackMessage
	Source  *MessageSource
}
type SlackMessages interface {
	Create(context.Context, *models.SlackMessage) error
	ListByTargets(context.Context, string, string, []string, pgtx.ReadFrom) ([]MessageWithSource, error)
	DeleteByID(context.Context, string) error
	DetachFromAlerts(context.Context, []string) error
	DeleteCreatedBefore(context.Context, time.Time) (int, error)
}
