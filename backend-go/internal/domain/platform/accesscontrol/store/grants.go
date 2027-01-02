// Package store reads and writes what Access Control persists: memberships, role assignments,
// privileges and actor attributes.
package store

import (
	"context"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
)

// Grants reads what actors hold. Every implementation must pass accesscontroltest.RunGrantsContract.
type Grants interface {
	// FindActorGrants returns what the actor holds at the scope, directly and through its groups.
	// Without a membership there the result is empty: privileges and attributes are not read.
	// At an org or project scope inactive memberships are included, since the scope owner decides what
	// they mean; at a resource scope only active ones are. Memberships and their roles are ordered by ID.
	FindActorGrants(ctx context.Context, actor models.Actor, scope models.Scope) (models.ActorGrants, error)

	// FindGrantsFingerprint returns a value that changes whenever anything FindActorGrants would return
	// for the actor in the project (at the org, project and resource scopes) changes, including a
	// temporary grant running out.
	FindGrantsFingerprint(ctx context.Context, actor models.Actor, orgID uuid.UUID, projectID string) (string, error)
}
