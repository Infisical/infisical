// Package models holds a saved Agent Vault hook: a server of the customer's that the proxy asks before it sends a
// request for a service that uses it. Spec: backend/src/ee/services/agent-vault-hook.
package models

import (
	"strings"
	"time"

	"github.com/google/uuid"
)

// Hook is a saved hook. Its secret is sealed with the project's data key and never leaves the backend.
type Hook struct {
	id              uuid.UUID
	projectID       string
	name            string
	description     *string
	url             string
	encryptedSecret []byte
	createdAt       time.Time
	updatedAt       time.Time
}

// NewHook is a hook not yet saved. Fields are checked by ParseFields before they get here.
func NewHook(projectID string, fields Fields, encryptedSecret []byte) *Hook {
	return &Hook{projectID: projectID, name: fields.Name, description: fields.Description, url: fields.URL, encryptedSecret: encryptedSecret}
}

// HookRecord is a stored hook, for stores only.
type HookRecord struct {
	ID              uuid.UUID
	ProjectID       string
	Name            string
	Description     *string
	URL             string
	EncryptedSecret []byte
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// RestoreHook trusts stored data.
func RestoreHook(r HookRecord) *Hook {
	return &Hook{
		id: r.ID, projectID: r.ProjectID, name: r.Name, description: r.Description, url: r.URL,
		encryptedSecret: r.EncryptedSecret, createdAt: r.CreatedAt, updatedAt: r.UpdatedAt,
	}
}

func (h *Hook) ID() uuid.UUID           { return h.id }
func (h *Hook) ProjectID() string       { return h.projectID }
func (h *Hook) Name() string            { return h.name }
func (h *Hook) Description() *string    { return h.description }
func (h *Hook) URL() string             { return h.url }
func (h *Hook) EncryptedSecret() []byte { return h.encryptedSecret }
func (h *Hook) CreatedAt() time.Time    { return h.createdAt }
func (h *Hook) UpdatedAt() time.Time    { return h.updatedAt }

// Change is an update: a nil field keeps its value; ClearDescription sets the description to null.
type Change struct {
	Name             *string
	Description      *string
	ClearDescription bool
	URL              *string
	EncryptedSecret  []byte
}

// Renames reports whether the change gives the hook another name, ignoring case, which is how names are unique.
func (h *Hook) Renames(c Change) bool {
	return c.Name != nil && !strings.EqualFold(*c.Name, h.name)
}

// ChangesBehaviour reports whether the change alters what the hook does (its URL or secret), which the plan gates.
// A label change does not, so an org that lost the feature can still rename a hook.
func (h *Hook) ChangesBehaviour(c Change) bool {
	return (c.URL != nil && *c.URL != h.url) || c.EncryptedSecret != nil
}

// Apply returns the hook with the change made.
func (h *Hook) Apply(c Change) *Hook {
	next := *h
	if c.Name != nil {
		next.name = *c.Name
	}
	if c.ClearDescription {
		next.description = nil
	} else if c.Description != nil {
		next.description = c.Description
	}
	if c.URL != nil {
		next.url = *c.URL
	}
	if c.EncryptedSecret != nil {
		next.encryptedSecret = c.EncryptedSecret
	}
	return &next
}

// ServiceType is an Agent Vault service's kind.
type ServiceType string

// ServiceRef names a service that uses a hook.
type ServiceRef struct {
	ID          uuid.UUID
	Name        string
	Type        ServiceType
	HostPattern *string
}
