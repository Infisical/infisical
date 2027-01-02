// Package store reads what the Agent Vault core needs from the project and membership tables.
package store

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/agentvault/models"
)

// Resource names a table whose rows belong to one Agent Vault project.
type Resource string

const (
	ResourceAccessBundle Resource = "agent_vault_access_bundles"
	ResourceService      Resource = "agent_vault_services"
	ResourceSkill        Resource = "agent_vault_skills"
	ResourceHook         Resource = "agent_vault_hooks"
	ResourceProxy        Resource = "agent_vault_proxies"
	ResourceSession      Resource = "agent_vault_sessions"
	ResourceVariable     Resource = "agent_vault_variables"
)

// ResourceLookup finds the live Agent Vault project in orgID that row id of Resource belongs to. ProxyType filters
// agent_vault_proxies by type; services and skills sent inline with a session are never found.
type ResourceLookup struct {
	Resource  Resource
	ID        string
	OrgID     uuid.UUID
	ProxyType string
}

// Store reads Agent Vault projects and the resource grants actors hold in them. Missing rows are not errors.
type Store interface {
	// FindProjectID returns projectID when it is a live Agent Vault project of orgID, else "".
	FindProjectID(ctx context.Context, orgID uuid.UUID, projectID string) (string, error)
	// FindOriginalProjectID returns the org's original Agent Vault project, else "".
	FindOriginalProjectID(ctx context.Context, orgID uuid.UUID) (string, error)
	// FilterProjectIDs keeps the IDs that are live Agent Vault projects of orgID.
	FilterProjectIDs(ctx context.Context, orgID uuid.UUID, projectIDs []string) ([]string, error)
	// FindResourceProjectID returns the project the resource belongs to, else "".
	FindResourceProjectID(ctx context.Context, lookup ResourceLookup) (string, error)
	// ListResourceGrants lists the grants on resources of resourceTypes in projectID that actorID holds directly or
	// through a group it belongs to.
	ListResourceGrants(ctx context.Context, projectID string, actorID uuid.UUID, resourceTypes []string) ([]models.ResourceGrant, error)
}
