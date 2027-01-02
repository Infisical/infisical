package models

import (
	"fmt"
	"slices"
	"time"

	auditlog "github.com/infisical/api/internal/platform/audit"
)

const (
	// MaxRangeDays is how far apart a read's start and end may be.
	MaxRangeDays = 93
	// MatchCountCap is where a count stops; past it the caller gets the cap and "truncated".
	MatchCountCap = 10_000
)

// The actor metadata field holding the actor's id, per actor type.
var actorIDKeys = map[string]string{
	"user": "userId", "identity": "identityId", "kmipClient": "clientId", "service": "serviceId",
	"acmeProfile": "profileId", "acmeAccount": "accountId", "estAccount": "profileId", "scepAccount": "profileId",
	"microsoftAutoenrollmentAccount": "profileId", "gateway": "gatewayId", "relay": "relayId",
	"kmipServer": "kmipServerId", "agentVaultProxy": "agentVaultProxyId",
}

// The secret filters (environment, path, key) only mean something for these events.
var secretEventTypes = []auditlog.EventType{
	auditlog.EventTypeGetSecret, auditlog.EventTypeGetSecrets, auditlog.EventTypeDeleteSecrets,
	auditlog.EventTypeCreateSecrets, auditlog.EventTypeUpdateSecrets, auditlog.EventTypeCreateSecret,
	auditlog.EventTypeUpdateSecret, auditlog.EventTypeDeleteSecret, auditlog.EventTypeDashboardListSecrets,
	auditlog.EventTypeDashboardGetSecretValue,
}

// UnfilterableActorError is an actor id filter on an actor type that has no id.
type UnfilterableActorError struct{ ActorType string }

func (e UnfilterableActorError) Error() string {
	return fmt.Sprintf("Actor type '%s' does not support filtering by actor ID", e.ActorType)
}

// FilterInput is what a caller asks to read, before the rules about what each field means.
type FilterInput struct {
	OrgID         string
	ProjectID     string
	StartDate     time.Time
	EndDate       time.Time
	EventTypes    []auditlog.EventType
	EventClasses  []auditlog.EventClass
	UserAgentType string
	ActorType     string
	ActorID       string
	EventMetadata map[string]string
	Secret        SecretFilter
}

// NewFilter applies the read rules. It returns nil when the event classes asked for match none of
// the event types asked for, so the read is empty.
func NewFilter(in *FilterInput) (*Filter, error) {
	filter := &Filter{
		OrgID: in.OrgID, ProjectID: in.ProjectID, StartDate: in.StartDate, EndDate: in.EndDate,
		UserAgentType: in.UserAgentType, ActorType: in.ActorType, EventMetadata: in.EventMetadata,
	}

	// The actor's id is the user's when no actor type is given.
	if in.ActorID != "" {
		actorType := in.ActorType
		if actorType == "" {
			actorType = "user"
		}
		key, ok := actorIDKeys[actorType]
		if !ok {
			return nil, UnfilterableActorError{ActorType: actorType}
		}
		filter.ActorMetadataKey, filter.ActorMetadataValue = key, in.ActorID
	}

	included := in.EventTypes
	var excluded []auditlog.EventType
	if len(in.EventClasses) > 0 {
		resolved := auditlog.ResolveEventClassFilter(in.EventClasses, in.EventTypes)
		if resolved == nil {
			return nil, nil //nolint:nilnil // nothing can match: the caller answers with an empty result
		}
		included, excluded = resolved.EventTypes, resolved.ExcludeEventTypes
	}
	if len(included) > 0 {
		filter.EventTypes = eventTypeNames(included)
	}
	if len(excluded) > 0 {
		filter.ExcludedEventTypes = eventTypeNames(excluded)
	}

	// Only on a project's logs, and only when every event type or one of the secret events is asked for.
	readsSecretEvents := len(included) == 0 || slices.ContainsFunc(included, func(eventType auditlog.EventType) bool {
		return slices.Contains(secretEventTypes, eventType)
	})
	if in.ProjectID != "" && readsSecretEvents {
		filter.Secret = in.Secret
	}
	return filter, nil
}

func eventTypeNames(eventTypes []auditlog.EventType) []string {
	names := make([]string, len(eventTypes))
	for i, eventType := range eventTypes {
		names[i] = string(eventType)
	}
	return names
}

// Cursor is the position of a log in the newest-first order. CreatedAt keeps the stored
// microseconds, so logs written in the same millisecond are not skipped.
type Cursor struct {
	CreatedAt time.Time
	ID        string
}

// CursorOf is the position just after the log.
func CursorOf(log *Log) *Cursor {
	return &Cursor{CreatedAt: log.CreatedAt, ID: log.ID}
}

// Before reports whether the log comes after the cursor in the newest-first order.
func (c *Cursor) Before(log *Log) bool {
	if !log.CreatedAt.Equal(c.CreatedAt) {
		return log.CreatedAt.Before(c.CreatedAt)
	}
	return log.ID < c.ID
}

// ActorMetadataIDKey is the actor metadata field holding the id of an actor of this type, or ""
// when the type has no id.
func ActorMetadataIDKey(actorType string) string {
	return actorIDKeys[actorType]
}
