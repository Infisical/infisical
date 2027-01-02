package models

import (
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type Record struct {
	ID, SourceFolderID               uuid.UUID
	SourceProjectID, TargetProjectID string
	CreatedAt, UpdatedAt             time.Time
}

type Grant struct{ record Record }

func New(source string, folder uuid.UUID, target string) (*Grant, error) {
	if source == target {
		return nil, errutil.BadRequest("Source and target project cannot be the same")
	}
	return &Grant{record: Record{SourceProjectID: source, SourceFolderID: folder, TargetProjectID: target}}, nil
}

func Restore(r *Record) *Grant                { return &Grant{record: *r} }
func (g *Grant) Record() Record               { return g.record }
func (g *Grant) IsFrom(projectID string) bool { return g.record.SourceProjectID == projectID }

func CanonicalPath(path string) string {
	return "/" + strings.Join(strings.FieldsFunc(path, func(r rune) bool { return r == '/' }), "/")
}

type Listing struct {
	Grant                                        *Grant
	FolderName, EnvironmentName, EnvironmentSlug string
	OtherProjectName, OtherProjectSlug           string
	SecretCount                                  int
}

type Usage struct {
	ImportCount, ReferenceCount int
}
