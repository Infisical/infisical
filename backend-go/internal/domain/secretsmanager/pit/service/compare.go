package service

import (
	"context"
	"encoding/json"
	"slices"

	"github.com/google/uuid"

	commitmodels "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type CompareInput struct {
	ProjectID    string
	CommitID     string
	FolderID     string
	DeepRollback bool
}

// DiffDetail is one difference with the versions it moves between.
type DiffDetail struct {
	commitmodels.Difference
	// HasVersions is false when the TS backend leaves versions out: a resource with version 0.
	HasVersions    bool
	SecretVersions []SecretVersionView
	FolderVersions []models.FolderVersion
}

type FolderDiff struct {
	FolderID   uuid.UUID
	FolderName string
	FolderPath string
	Changes    []DiffDetail
}

type Comparison struct {
	Diffs       []FolderDiff
	Environment string
	FolderPath  string
}

var errDeepCompareNotImplemented = errutil.NotImplemented("Deep rollback comparison is not implemented yet")

// Compare lists what a rollback of the folder to the commit would change.
func (s *Service) Compare(ctx context.Context, actor *auth.Identity, in CompareInput) (*Comparison, error) {
	folderID, err := uuid.Parse(in.FolderID)
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to execute db ops").WithErrf("pit.Compare(folder=%s): %w", in.FolderID, err)
	}
	loc, err := s.deps.Folders.Locate(ctx, in.ProjectID, folderID)
	if err != nil {
		return nil, err
	}
	if loc == nil {
		return nil, errutil.NotFound("Folder with ID %s not found", in.FolderID)
	}
	access, err := s.deps.Permission.ProjectAccess(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := assertReadCommits(access, loc.EnvSlug, loc.Path); err != nil {
		return nil, err
	}
	latest, err := s.deps.Commits.LatestCommitID(ctx, folderID, in.ProjectID)
	if err != nil {
		return nil, err
	}
	target, _, _, err := s.commitInProject(ctx, actor, in.ProjectID, in.CommitID)
	if err != nil {
		return nil, err
	}
	if target.FolderID != folderID {
		return nil, errutil.BadRequest("Commit with ID '%s' does not belong to folder with ID '%s'", in.CommitID, in.FolderID)
	}
	if latest == nil {
		return nil, errutil.NotFound("Latest commit not found")
	}
	if in.DeepRollback {
		return nil, errDeepCompareNotImplemented
	}
	diffs, err := s.deps.States.Compare(ctx, *latest, target.ID, in.ProjectID)
	if err != nil {
		return nil, err
	}
	decrypter, err := s.deps.Ciphers.ProjectDecrypter(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if diffs, err = s.dropUnchangedUpdates(ctx, decrypter, diffs); err != nil {
		return nil, err
	}
	changes := make([]DiffDetail, 0, len(diffs))
	for _, d := range diffs {
		detail := DiffDetail{Difference: d, HasVersions: d.Resource.Version != 0}
		if detail.HasVersions {
			numbers := []int{d.Resource.Version}
			if d.Type == commitmodels.DiffUpdate {
				numbers = append(numbers, d.From.Version)
			}
			switch d.Resource.Kind {
			case commitmodels.ResourceSecret:
				if !access.CanReadCommits(loc.EnvSlug, loc.Path) {
					return nil, errutil.Forbidden("You do not have permission to read secret versions")
				}
				detail.SecretVersions, err = s.secretVersions(ctx, actor, access, decrypter, *loc, d.Resource.ID, numbers)
			case commitmodels.ResourceFolder:
				detail.FolderVersions, err = s.deps.Commits.FolderVersions(ctx, d.Resource.ID, numbers)
			}
			if err != nil {
				return nil, err
			}
		}
		changes = append(changes, detail)
	}
	return &Comparison{
		Diffs:       []FolderDiff{{FolderID: folderID, FolderName: loc.FolderName, FolderPath: loc.Path, Changes: changes}},
		Environment: loc.EnvSlug,
		FolderPath:  loc.Path,
	}, nil
}

// dropUnchangedUpdates removes updates between two versions with the same content, and updates whose
// other version no longer exists, as the TS backend counts distinct versions and drops a count of one.
func (s *Service) dropUnchangedUpdates(ctx context.Context, decrypter Decrypter, diffs []commitmodels.Difference) ([]commitmodels.Difference, error) {
	unchanged := map[uuid.UUID]bool{}
	for _, d := range diffs {
		if d.Type != commitmodels.DiffUpdate || d.Resource.Version == 0 || d.From == nil || d.From.Version == 0 {
			continue
		}
		numbers := []int{d.Resource.Version, d.From.Version}
		var distinct int
		switch d.Resource.Kind {
		case commitmodels.ResourceFolder:
			versions, err := s.deps.Commits.FolderVersions(ctx, d.Resource.ID, numbers)
			if err != nil {
				return nil, err
			}
			distinct = countDistinct(versions, func(a, b models.FolderVersion) bool {
				return a.Name == b.Name && equalPtr(a.Description, b.Description)
			})
		case commitmodels.ResourceSecret:
			versions, err := s.deps.Commits.SecretVersions(ctx, d.Resource.ID, numbers)
			if err != nil {
				return nil, err
			}
			views := make([]SecretVersionView, 0, len(versions))
			for _, v := range versions {
				view, err := decryptVersion(decrypter, v)
				if err != nil {
					return nil, err
				}
				views = append(views, view)
			}
			distinct = countDistinct(views, sameSnapshot)
		}
		if distinct == 1 {
			unchanged[d.Resource.ID] = true
		}
	}
	return slices.DeleteFunc(diffs, func(d commitmodels.Difference) bool { return unchanged[d.Resource.ID] }), nil
}

func sameSnapshot(a, b SecretVersionView) bool {
	return a.Key == b.Key && a.Comment == b.Comment && a.Value == b.Value &&
		equalPtr(a.SkipMultilineEncoding, b.SkipMultilineEncoding) && equalPtr(a.ReminderRepeatDays, b.ReminderRepeatDays) &&
		equalPtr(a.ReminderNote, b.ReminderNote) && slices.Equal(a.TagSlugs, b.TagSlugs) && sameJSON(a.SecretVersion.Metadata, b.SecretVersion.Metadata)
}

func sameJSON(a, b []byte) bool {
	if len(a) == 0 || len(b) == 0 {
		return len(a) == len(b)
	}
	var x, y any
	if json.Unmarshal(a, &x) != nil || json.Unmarshal(b, &y) != nil {
		return string(a) == string(b)
	}
	xb, _ := json.Marshal(x)
	yb, _ := json.Marshal(y)
	return string(xb) == string(yb)
}

func equalPtr[T comparable](a, b *T) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func countDistinct[T any](items []T, same func(a, b T) bool) int {
	var distinct []T
	for _, it := range items {
		if !slices.ContainsFunc(distinct, func(d T) bool { return same(d, it) }) {
			distinct = append(distinct, it)
		}
	}
	return len(distinct)
}
