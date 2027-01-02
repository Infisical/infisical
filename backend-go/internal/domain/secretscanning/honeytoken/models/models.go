// Package models holds honey tokens: decoy credentials planted as secrets, whose use raises an alert.
package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"
)

type Type string

const (
	TypeAWS    Type = "aws"
	TypeOpenAI Type = "openai"
)

type Status string

const (
	StatusActive      Status = "active"
	StatusTriggered   Status = "triggered"
	StatusRevoked     Status = "revoked"
	StatusUnavailable Status = "unavailable"
)

type ManagedBy string

const (
	ManagedByInstance     ManagedBy = "instance"
	ManagedByOrganization ManagedBy = "organization"
)

// Config says whose provider account backs the token.
type Config struct {
	ManagedBy       ManagedBy `json:"managedBy"`
	ConnectionID    *string   `json:"connectionId,omitempty"`
	OpenAIProjectID *string   `json:"openaiProjectId,omitempty"`
}

type Environment struct {
	ID   uuid.UUID
	Name string
	Slug string
}

// HoneyToken is a live token: one whose folder still exists.
type HoneyToken struct {
	ID             uuid.UUID
	Name           string
	Description    *string
	Type           Type
	Status         Status
	ProjectID      string
	FolderID       uuid.UUID
	SecretsMapping map[string]string
	Config         Config
	LastCheckError *string
	LastResetAt    *time.Time
	CreatedAt      time.Time
	UpdatedAt      time.Time
	// Environment and FolderName are nil while the token's environment is pending deletion.
	Environment *Environment
	FolderName  *string
}

// Location is where a token's folder sits, which permission conditions match on.
type Location struct {
	EnvironmentSlug string
	SecretPath      string
}

// PermissionFields are the CASL fields of the location; an unknown location matches as the root of no environment.
func (l *Location) PermissionFields() map[string]any {
	if l == nil {
		return map[string]any{"environment": "", "secretPath": "/"}
	}
	return map[string]any{"environment": l.EnvironmentSlug, "secretPath": l.SecretPath}
}

type Event struct {
	ID           uuid.UUID
	HoneyTokenID uuid.UUID
	EventType    string
	Metadata     json.RawMessage
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

const (
	DefaultEventLimit = 25
	MaxEventLimit     = 100
)
