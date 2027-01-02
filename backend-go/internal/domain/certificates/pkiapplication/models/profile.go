package models

import (
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// Profile is a certificate profile attached to an application, with the enrollment methods configured
// for it in that application.
type Profile struct {
	// LinkID is the attachment row, which enrollment configs reference.
	LinkID                          uuid.UUID
	ApplicationID                   uuid.UUID
	ProfileID                       uuid.UUID
	ProfileSlug                     string
	ProfileDescription              *string
	EstConfigID                     *uuid.UUID
	APIConfigID                     *uuid.UUID
	AcmeConfigID                    *uuid.UUID
	ScepConfigID                    *uuid.UUID
	MicrosoftAutoenrollmentConfigID *uuid.UUID
	CreatedAt                       time.Time
	UpdatedAt                       time.Time
}

// CertificateProfile is the part of a project's certificate profile attaching reads: its permission
// conditions match on the slug.
type CertificateProfile struct {
	ID   uuid.UUID
	Slug string
}

// ProfilesOutsideProject is the refusal when some requested profiles are not in the project.
func ProfilesOutsideProject() error {
	return errutil.BadRequest("One or more profileIds do not belong to this organization.")
}

// ProfileNotAttached is the refusal for detaching a profile the application does not have.
func ProfileNotAttached(applicationID, profileID uuid.UUID) error {
	return errutil.NotFound("Profile '%s' is not attached to application '%s'.", profileID, applicationID)
}

// ProfileNotFound is the refusal for a profile that is not in the project.
func ProfileNotFound(profileID uuid.UUID) error {
	return errutil.NotFound("Profile '%s' not found in this organization.", profileID)
}

// MissingProfiles returns the ids not in attached, keeping the requested order.
func MissingProfiles(requested []uuid.UUID, attached []Profile) []uuid.UUID {
	have := make(map[uuid.UUID]bool, len(attached))
	for _, p := range attached {
		have[p.ProfileID] = true
	}
	var missing []uuid.UUID
	for _, id := range requested {
		if !have[id] {
			missing = append(missing, id)
			have[id] = true
		}
	}
	return missing
}

// CertificateSync is the part of a certificate sync of the application that detaching a profile reads.
type CertificateSync struct {
	Name       string
	ProfileIDs []string
}

// CheckProfileNotFilteredBySyncs refuses detaching a profile that certificate syncs select
// certificates by, naming up to five of them.
func CheckProfileNotFilteredBySyncs(profileID uuid.UUID, syncs []CertificateSync) error {
	var names []string
	for _, sync := range syncs {
		for _, id := range sync.ProfileIDs {
			if id == profileID.String() {
				names = append(names, sync.Name)
				break
			}
		}
	}
	if len(names) == 0 {
		return nil
	}
	sort.Strings(names)
	preview := strings.Join(names[:min(5, len(names))], ", ")
	if remaining := len(names) - 5; remaining > 0 {
		preview = fmt.Sprintf("%s, and %d more", preview, remaining)
	}
	if len(names) == 1 {
		return errutil.BadRequest("Cannot detach this certificate profile while 1 certificate sync selects certificates by it (%s). Remove the certificate profile filter from that sync first.", preview)
	}
	return errutil.BadRequest("Cannot detach this certificate profile while %d certificate syncs select certificates by it (%s). Remove the certificate profile filter from those syncs first.", len(names), preview)
}

func itoa(n int) string { return fmt.Sprintf("%d", n) }
