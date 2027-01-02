package models

import "time"

// Page is a window over a result.
type Page struct {
	Limit  int
	Offset int
}

// SecretFilter narrows logs to events about secrets at a location.
type SecretFilter struct {
	Environment string
	SecretPath  string
	SecretKey   string
}

// Filter selects an organization's logs in a time window. Zero-valued fields do not filter.
type Filter struct {
	OrgID     string
	StartDate time.Time
	// EndDate is exclusive.
	EndDate   time.Time
	ProjectID string
	// ActorType is the actor kind, for example "user".
	ActorType string
	// ActorMetadataKey and ActorMetadataValue match one actor: the id field of its kind and the id.
	ActorMetadataKey   string
	ActorMetadataValue string
	UserAgentType      string
	EventTypes         []string
	ExcludedEventTypes []string
	// EventMetadata matches logs whose metadata has each key with exactly that string value.
	EventMetadata map[string]string
	Secret        SecretFilter
}
