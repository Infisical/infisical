package models

import (
	"fmt"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// ChangeVia is how a revocation, deletion or renewal reached Infisical. It is stored, so a value is never
// renamed or reused.
type ChangeVia string

const (
	ViaUI                 ChangeVia = "ui"
	ViaAPI                ChangeVia = "api"
	ViaTerraform          ChangeVia = "terraform"
	ViaCLI                ChangeVia = "cli"
	ViaKubernetesOperator ChangeVia = "kubernetes-operator"
	ViaSDK                ChangeVia = "sdk"
)

// actorNameMaxLength is the width of the certificates' *ActorName text columns.
const actorNameMaxLength = 255

// Change records who changed a certificate's status and how. ActorID is nil for the platform.
type Change struct {
	ActorType string
	ActorID   *uuid.UUID
	ActorName *string
	Via       ChangeVia
}

// NewChange keeps the actor's name as it is now, cut to the stored width, so the record still names them
// after a rename or removal.
func NewChange(actorType string, actorID *uuid.UUID, actorName *string, via ChangeVia) Change {
	if actorName != nil && *actorName == "" {
		actorName = nil
	}
	if actorName != nil && len([]rune(*actorName)) > actorNameMaxLength {
		cut := string([]rune(*actorName)[:actorNameMaxLength])
		actorName = &cut
	}
	return Change{ActorType: actorType, ActorID: actorID, ActorName: actorName, Via: via}
}

// StatusIgnoringDeletion is the status a certificate had, or would have, regardless of deletion: what a delete
// records as the status at deletion.
func (c *Certificate) StatusIgnoringDeletion(at time.Time) Status {
	rec := c.rec
	rec.DeletedAt = nil
	return Restore(rec).CurrentStatus(at)
}

// AssertNotAlreadyDeleted refuses deleting a certificate a second time.
func (c *Certificate) AssertNotAlreadyDeleted() error {
	if !c.IsDeleted() {
		return nil
	}
	return errutil.BadRequest("%s", fmt.Sprintf("Certificate '%s' was already deleted on %s.", c.DisplayName(), c.deletedOn()))
}

// SameCoverage reports whether the certificate still sits in the Application and profile a decision was made for.
func (c *Certificate) SameCoverage(other *Certificate) (same bool, applicationChanged bool) {
	appChanged := !uuidPtrEqual(c.rec.ApplicationID, other.rec.ApplicationID)
	return !appChanged && uuidPtrEqual(c.rec.ProfileID, other.rec.ProfileID), appChanged
}

func uuidPtrEqual(a, b *uuid.UUID) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}
