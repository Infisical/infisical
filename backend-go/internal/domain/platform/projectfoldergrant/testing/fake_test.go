package projectfoldergranttest

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/models"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/store"
)

func TestFakeStoreContract(t *testing.T) {
	f := NewFakeStore()
	out := models.Listing{OtherProjectName: "target", SecretCount: 1}
	in := models.Listing{OtherProjectName: "source", OtherProjectSlug: "source-slug", SecretCount: 1}
	query := store.UsageQuery{TargetProjectID: "target", SourceEnvironmentID: uuid.New(), SourcePath: "/"}
	usage := models.Usage{ImportCount: 1, ReferenceCount: 1}
	f.SetListings(out, in)
	f.SetUsage(query, usage)
	RunStoreContract(t, f, Fixtures{Source: "source", Target: "target", Folder: uuid.New(), Outgoing: out, Incoming: in, Query: query, Usage: usage})
}
