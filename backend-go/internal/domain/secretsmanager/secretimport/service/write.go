package service

import (
	"context"
	"fmt"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type CreateInput struct {
	ProjectID         string
	Environment       string
	Path              string
	SourceProjectID   string
	SourceEnvironment string
	SourcePath        string
	IsReplication     bool
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, in CreateInput) (*Detailed, error) {
	ability, err := s.assert(ctx, actor, in.ProjectID, ActionCreate, in.Environment, in.Path)
	if err != nil {
		return nil, err
	}
	sourceProjectID := in.ProjectID
	crossProject := in.SourceProjectID != "" && in.SourceProjectID != in.ProjectID
	if crossProject {
		sourceProjectID = in.SourceProjectID
		if err := s.assertCrossProjectImportAllowed(ctx, actor.OrgID, in); err != nil {
			return nil, err
		}
	} else if err := assertDescribe(ability, in.SourceEnvironment, in.SourcePath); err != nil {
		return nil, err
	}
	if in.IsReplication {
		if crossProject {
			return nil, errutil.BadRequest("Replication is not supported for cross-project imports")
		}
		return nil, errutil.NotImplemented("Secret replication is not implemented yet")
	}
	if err := s.deps.Projects.AssertWritable(ctx, in.ProjectID); err != nil {
		return nil, err
	}
	folder, err := s.folder(ctx, in.ProjectID, in.Environment, in.Path)
	if err != nil {
		return nil, err
	}
	source, err := s.deps.Environments.FindBySlug(ctx, sourceProjectID, in.SourceEnvironment)
	if err != nil {
		return nil, err
	}
	if source == nil {
		return nil, errutil.NotFound("The requested entity is not found")
	}
	if !crossProject && source.ID == folder.Environment.ID && in.SourcePath == in.Path {
		return nil, errutil.BadRequest("Cyclic import not allowed")
	}
	if err := s.assertNotCyclic(ctx, sourceProjectID, folder, in.Path, source, in.SourcePath); err != nil {
		return nil, err
	}
	capacity, err := s.deps.Limits.ImportCapacity(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}

	var created *models.Import
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if err := st.Folders.LockForUpdate(ctx, []uuid.UUID{folder.ID}); err != nil {
			return err
		}
		if err := assertSourceNotImported(ctx, st, folder.ID, in.Path, source, in.SourcePath, false, uuid.Nil); err != nil {
			return err
		}
		used, err := st.Imports.CountInFolder(ctx, folder.ID)
		if err != nil {
			return err
		}
		if err := capacity.AssertWithin(used, 1, func(max int) string {
			return fmt.Sprintf("Folder '%s' already has the maximum of %d secret imports. Remove imports you no longer use before adding another.", in.Path, max)
		}); err != nil {
			return err
		}
		if !crossProject {
			if err := assertDirectImportAllowed(ctx, st, in.ProjectID, in.Environment, folder.ID); err != nil {
				return err
			}
		}
		last, err := st.Imports.LastPosition(ctx, folder.ID)
		if err != nil {
			return err
		}
		created, err = st.Imports.Create(ctx, models.New(models.NewInput{
			FolderID: folder.ID, ImportEnv: source.ID, ImportPath: in.SourcePath, Position: last + 1,
		}))
		if err != nil {
			return err
		}
		return s.deps.Events.ImportModified(ctx, tx, ImportModified{
			ImportID: created.ID(), ProjectID: in.ProjectID, Environment: in.Environment, SecretPath: folder.Path, Type: ModificationCreated,
		})
	})
	if err != nil {
		return nil, err
	}
	if err := s.afterWrite(ctx, actor, in.ProjectID, folder, in.Path); err != nil {
		return nil, err
	}
	return &Detailed{Import: created, Source: *source}, nil
}

// assertCrossProjectImportAllowed requires sharing on the plan and in the organization, a source project of
// the same organization, and a grant sharing the source folder with the project.
func (s *Service) assertCrossProjectImportAllowed(ctx context.Context, orgID uuid.UUID, in CreateInput) error {
	planAllows, err := s.deps.CrossProject.PlanAllowsSharing(ctx, orgID)
	if err != nil {
		return err
	}
	orgAllows, err := s.deps.CrossProject.SharingAllowed(ctx, orgID)
	if err != nil {
		return err
	}
	if !planAllows || !orgAllows {
		return errutil.Forbidden("Cross-project secret sharing is not enabled for this organization")
	}
	sourceOrg, err := s.deps.CrossProject.ProjectOrgID(ctx, in.SourceProjectID)
	if err != nil {
		return err
	}
	if sourceOrg == nil || *sourceOrg != orgID {
		return errutil.NotFound("Source project not found")
	}
	sourceFolder, err := s.deps.Folders.FindByPath(ctx, in.SourceProjectID, in.SourceEnvironment, in.SourcePath)
	if err != nil {
		return err
	}
	if sourceFolder == nil {
		return errutil.NotFound("Source project not found")
	}
	granted, err := s.deps.CrossProject.GrantedFolders(ctx, in.ProjectID, []uuid.UUID{sourceFolder.ID})
	if err != nil {
		return err
	}
	if !granted[sourceFolder.ID] {
		return errutil.Forbidden("No project grant found allowing this cross-project import")
	}
	return nil
}

type UpdateInput struct {
	ID                uuid.UUID
	ProjectID         string
	Environment       string
	Path              string
	SourceEnvironment *string
	SourcePath        *string
	Position          *int
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, in UpdateInput) (*Detailed, error) {
	ability, err := s.assert(ctx, actor, in.ProjectID, ActionEdit, in.Environment, in.Path)
	if err != nil {
		return nil, err
	}
	folder, err := s.folder(ctx, in.ProjectID, in.Environment, in.Path)
	if err != nil {
		return nil, err
	}
	existing, err := s.deps.Imports.FindInFolder(ctx, folder.ID, in.ID)
	if err != nil {
		return nil, err
	}
	if existing == nil {
		return nil, errutil.BadRequest("Secret import not found")
	}

	envGiven := in.SourceEnvironment != nil && *in.SourceEnvironment != ""
	pathGiven := in.SourcePath != nil && *in.SourcePath != ""
	var source *Environment
	if envGiven {
		source, err = s.deps.Environments.FindBySlug(ctx, in.ProjectID, *in.SourceEnvironment)
	} else {
		source, err = s.deps.Environments.FindByID(ctx, existing.ImportEnv())
	}
	if err != nil {
		return nil, err
	}
	if source == nil {
		return nil, errutil.NotFound("The requested entity is not found")
	}
	sourcePath := existing.ImportPath()
	if pathGiven {
		sourcePath = *in.SourcePath
	}
	sourceChanging := (envGiven && source.ID != existing.ImportEnv()) || (pathGiven && sourcePath != existing.ImportPath())
	if envGiven || pathGiven {
		if err := assertDescribe(ability, source.Slug, sourcePath); err != nil {
			return nil, err
		}
	}
	if err := s.assertNotCyclic(ctx, in.ProjectID, folder, in.Path, source, sourcePath); err != nil {
		return nil, err
	}

	var saved *models.Import
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		if envGiven || pathGiven {
			if err := s.assertUpdatedSourceNotImported(ctx, st, folder, in, source, envGiven, pathGiven); err != nil {
				return err
			}
		}
		if sourceChanging && !existing.IsReplication() && source.ProjectID == in.ProjectID {
			if err := assertDirectImportAllowed(ctx, st, in.ProjectID, in.Environment, folder.ID); err != nil {
				return err
			}
		}
		imp, err := st.Imports.FindInFolder(ctx, folder.ID, in.ID)
		if err != nil {
			return err
		}
		if imp == nil {
			return errutil.BadRequest("Secret import not found")
		}
		if in.Position != nil && *in.Position != 0 {
			if err := move(ctx, st, folder, in.Path, imp, *in.Position); err != nil {
				return err
			}
		}
		nextEnv, nextPath := imp.ImportEnv(), imp.ImportPath()
		if envGiven {
			nextEnv = source.ID
		}
		if pathGiven {
			nextPath = *in.SourcePath
		}
		imp.PointTo(nextEnv, nextPath)
		if saved, err = st.Imports.Save(ctx, imp); err != nil {
			return err
		}
		return s.deps.Events.ImportModified(ctx, tx, ImportModified{
			ImportID: saved.ID(), ProjectID: in.ProjectID, Environment: in.Environment, SecretPath: folder.Path, Type: ModificationUpdated,
		})
	})
	if err != nil {
		return nil, err
	}
	if err := s.deps.Caches.InvalidateSecrets(ctx, in.ProjectID); err != nil {
		return nil, err
	}
	return &Detailed{Import: saved, Source: *source}, nil
}

// assertUpdatedSourceNotImported rereads the import under the folder lock: the row read before the
// transaction can come from a lagging replica, and the write keeps whichever of environment and path
// the request leaves out.
func (s *Service) assertUpdatedSourceNotImported(ctx context.Context, st Stores, folder *Folder, in UpdateInput, source *Environment, envGiven, pathGiven bool) error {
	if err := st.Folders.LockForUpdate(ctx, []uuid.UUID{folder.ID}); err != nil {
		return err
	}
	current, err := st.Imports.FindInFolder(ctx, folder.ID, in.ID)
	if err != nil {
		return err
	}
	if current == nil {
		return errutil.BadRequest("Secret import not found")
	}
	nextEnv, nextPath := source, current.ImportPath()
	if pathGiven {
		nextPath = *in.SourcePath
	}
	if !envGiven && current.ImportEnv() != source.ID {
		if nextEnv, err = s.deps.Environments.FindByID(ctx, current.ImportEnv()); err != nil {
			return err
		}
	}
	if nextEnv == nil || (nextEnv.ID == current.ImportEnv() && nextPath == current.ImportPath()) {
		return nil
	}
	return assertSourceNotImported(ctx, st, folder.ID, in.Path, nextEnv, nextPath, current.IsReplication(), in.ID)
}

// move places imp at target. A replication import and its reserved import move as one pair: the
// other imports are renumbered from 1 leaving a two-slot gap where the pair lands.
func move(ctx context.Context, st Stores, folder *Folder, folderPath string, imp *models.Import, target int) error {
	if !imp.IsReplication() {
		if err := st.Imports.Shift(ctx, folder.ID, imp.Position(), target, 1); err != nil {
			return err
		}
		imp.MoveTo(target)
		return nil
	}

	all, err := st.Imports.ListAllInFolder(ctx, folder.ID)
	if err != nil {
		return err
	}
	reservedPath := imp.ReplicationFolderPath(folderPath)
	var reserved *models.Import
	others := make([]*models.Import, 0, len(all))
	for _, other := range all {
		switch {
		case other.ID() == imp.ID():
		case reserved == nil && other.IsReserved() && other.ImportEnv() == folder.Environment.ID && other.ImportPath() == reservedPath:
			reserved = other
		default:
			others = append(others, other)
		}
	}

	insertAt := len(others)
	for i, other := range others {
		if other.Position() != target {
			continue
		}
		insertAt = i
		if target > imp.Position() {
			insertAt = i + 1
		}
		break
	}
	positions := make(map[uuid.UUID]int, len(all))
	next := 1
	for i, other := range others {
		if i == insertAt {
			next += 2
		}
		positions[other.ID()] = next
		next++
	}
	final := insertAt + 1
	positions[imp.ID()] = final
	if reserved != nil {
		positions[reserved.ID()] = final + 1
	}
	if err := st.Imports.SetPositions(ctx, positions); err != nil {
		return err
	}
	imp.MoveTo(final)
	return nil
}
