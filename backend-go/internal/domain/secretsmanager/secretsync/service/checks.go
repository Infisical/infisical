package service

import (
	"context"
	"fmt"
	"reflect"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/registry"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

const maxReportedConflicts = 5

// Conflict is a destination key that more than one folder would write.
type Conflict struct {
	Key   string
	Paths []string
}

// FolderCount is how many secrets one synced folder holds.
type FolderCount struct {
	Path        string
	SecretCount int
}

func (s *Service) syncedFolders(ctx context.Context, projectID, environment string, source models.Folder, includeAllSubFolders bool) ([]models.Folder, error) {
	if !includeAllSubFolders {
		return []models.Folder{source}, nil
	}
	folders, err := s.deps.Folders.Tree(ctx, projectID, environment, source.Path)
	if err != nil {
		return nil, err
	}
	if len(folders) == 0 {
		return nil, errutil.BadRequest("Could not find the folder \"%s\" in environment \"%s\". Update the sync's source environment and secret path.", source.Path, environment)
	}
	return folders, nil
}

// assertCanReadSyncedFolders requires the actor to see the secrets of every folder the sync reads,
// so a sync cannot be used to copy secrets out of a folder the actor cannot read.
func (s *Service) assertCanReadSyncedFolders(ctx context.Context, perm Permission, projectID, environment string, source models.Folder, includeAllSubFolders bool) error {
	folders, err := s.syncedFolders(ctx, projectID, environment, source, includeAllSubFolders)
	if err != nil {
		return err
	}
	for _, f := range folders {
		if !perm.CanDescribeSecrets(environment, f.Path) {
			return errutil.Forbidden("You do not have permission to read secrets at path \"%s\" in environment \"%s\".", f.Path, environment)
		}
	}
	return nil
}

// conflicts groups the synced secrets by the key they get at the destination.
// TODO(port): secret-sync-core: imported secrets are not yet part of the payload, so a key an
// import brings into a folder is not counted.
func (s *Service) conflicts(ctx context.Context, projectID, environment string, folders []models.Folder, keySchema string) ([]Conflict, []FolderCount, error) {
	keys, err := s.deps.SecretKeys.KeysByFolder(ctx, projectID, folders)
	if err != nil {
		return nil, nil, err
	}
	var order []string
	paths := map[string][]string{}
	counts := make([]FolderCount, 0, len(folders))
	for _, f := range folders {
		if len(keys[f.ID]) > 0 {
			counts = append(counts, FolderCount{Path: f.Path, SecretCount: len(keys[f.ID])})
		}
		for _, key := range keys[f.ID] {
			destKey := models.KeyWithSchema(key, environment, keySchema)
			if _, seen := paths[destKey]; !seen {
				order = append(order, destKey)
			}
			paths[destKey] = append(paths[destKey], f.Path)
		}
	}
	var out []Conflict
	for _, key := range order {
		if len(paths[key]) > 1 {
			p := slices.Clone(paths[key])
			slices.Sort(p)
			out = append(out, Conflict{Key: key, Paths: p})
		}
	}
	slices.SortFunc(counts, func(a, b FolderCount) int { return strings.Compare(a.Path, b.Path) })
	return out, counts, nil
}

func describeConflicts(conflicts []Conflict) string {
	shown := conflicts[:min(len(conflicts), maxReportedConflicts)]
	parts := make([]string, len(shown))
	for i, c := range shown {
		parts[i] = fmt.Sprintf("%q in %s", c.Key, strings.Join(c.Paths, " and "))
	}
	out := strings.Join(parts, "; ")
	if rest := len(conflicts) - len(shown); rest > 0 {
		out += fmt.Sprintf(", and %d more", rest)
	}
	return out
}

func (s *Service) assertFlattenable(ctx context.Context, projectID, environment string, source models.Folder, keySchema string) error {
	folders, err := s.syncedFolders(ctx, projectID, environment, source, true)
	if err != nil {
		return err
	}
	conflicts, _, err := s.conflicts(ctx, projectID, environment, folders, keySchema)
	if err != nil {
		return err
	}
	if len(conflicts) > 0 {
		return errutil.BadRequest("This destination stores secrets in a single flat list, so each name can be used only once. These names are used in more than one folder: %s. Rename or move one secret in each pair, or point the sync at a narrower secret path.", describeConflicts(conflicts))
	}
	return nil
}

func preserveFolderStructureProblem(p registry.Provider, config map[string]any) string {
	if p.PreserveFolderStructureProblem == nil {
		return fmt.Sprintf("Preserving folder structure is not supported for %s syncs.", p.Destination.Name())
	}
	return p.PreserveFolderStructureProblem(config)
}

// preservesFolderStructure reports whether the sync keeps its folders as path segments instead
// of flattening every synced folder into one list.
func preservesFolderStructure(p registry.Provider, config, options map[string]any) bool {
	return models.OptionBool(options, "preserveFolderStructure") && preserveFolderStructureProblem(p, config) == ""
}

func assertCanPreserveFolderStructure(p registry.Provider, config map[string]any, includeAllSubFolders bool, options map[string]any) error {
	if !models.OptionBool(options, "preserveFolderStructure") {
		return nil
	}
	if !includeAllSubFolders {
		return errutil.BadRequest("Preserving folder structure only applies to a sync that includes subfolders. Turn on subfolders, or turn off preserving folder structure.")
	}
	if problem := preserveFolderStructureProblem(p, config); problem != "" {
		return errutil.BadRequest("%s", problem)
	}
	return nil
}

// DuplicateInput is a destination being checked against the org's other syncs.
type DuplicateInput struct {
	Destination       models.Destination
	ProjectID         string
	DestinationConfig map[string]any
	ConnectionID      *uuid.UUID
	ExcludeSyncID     *uuid.UUID
}

// Duplicate is the result of a duplicate-destination check. ProjectID is set only when the
// actor may see the project holding the other sync.
type Duplicate struct {
	HasDuplicate bool
	ProjectID    *string
}

// CheckDuplicateDestination reports whether another sync in the org writes to this destination.
func (s *Service) CheckDuplicateDestination(ctx context.Context, actor *auth.Identity, in DuplicateInput) (Duplicate, error) {
	if _, err := s.assert(ctx, actor, in.ProjectID, ActionRead, nil); err != nil {
		return Duplicate{}, err
	}
	if in.DestinationConfig == nil {
		return Duplicate{}, nil
	}
	return s.findDuplicate(ctx, actor, in), nil
}

// findDuplicate never fails: a check that cannot complete does not block the caller, as in TS.
func (s *Service) findDuplicate(ctx context.Context, actor *auth.Identity, in DuplicateInput) Duplicate {
	p, _ := lookupProvider(in.Destination)
	existing, err := s.deps.Store.ListByDestinationAndOrg(ctx, in.Destination, actor.OrgID)
	if err != nil {
		s.logger.WarnContext(ctx, "secret sync duplicate check failed", "error", err)
		return Duplicate{}
	}
	candidate := registry.Candidate{ConnectionID: in.ConnectionID, DestinationConfig: in.DestinationConfig}
	for _, sync := range existing {
		if in.ExcludeSyncID != nil && sync.ID() == *in.ExcludeSyncID {
			continue
		}
		if p.DuplicateKey != nil {
			if !reflect.DeepEqual(p.DuplicateKey(sync.DestinationConfig()), p.DuplicateKey(in.DestinationConfig)) {
				continue
			}
		} else if !sameDestinationConfig(in.Destination, sync.DestinationConfig(), in.DestinationConfig, p.DuplicateSkipFields) {
			continue
		}
		if p.IsDuplicate != nil {
			connID := sync.ConnectionID()
			dup, err := p.IsDuplicate(ctx, registry.Candidate{ConnectionID: &connID, DestinationConfig: sync.DestinationConfig()}, candidate)
			if err != nil || !dup {
				continue
			}
		}
		projectID := sync.ProjectID()
		if _, err := s.deps.Permissions.ForProject(ctx, actor, projectID); err != nil {
			s.logger.WarnContext(ctx, "duplicate secret sync destination detected but actor has no access to conflicting project",
				"actorId", actor.ActorID, "duplicateProjectId", projectID)
			return Duplicate{HasDuplicate: true}
		}
		return Duplicate{HasDuplicate: true, ProjectID: &projectID}
	}
	return Duplicate{}
}

// optionalScopeFields are config fields that, when empty, mean the same destination as when
// omitted.
var optionalScopeFields = map[models.Destination]string{
	models.DestinationBitbucket: "environmentId",
	models.DestinationTeamCity:  "buildConfig",
	models.DestinationQovery:    "environmentId",
}

// defaultedFields are config fields that configs saved before the field existed omit.
var defaultedFields = map[models.Destination]map[string]any{
	models.DestinationGitHub: {"secretType": "actions"},
}

var caseInsensitiveFields = map[models.Destination]string{
	models.DestinationJenkins: "folderPath",
}

func normalizeConfig(d models.Destination, config map[string]any) map[string]any {
	out := make(map[string]any, len(config))
	for k, v := range config {
		out[k] = v
	}
	if field, ok := optionalScopeFields[d]; ok {
		if v, present := out[field]; present && (v == nil || v == "") {
			delete(out, field)
		}
	}
	for k, v := range defaultedFields[d] {
		if _, ok := out[k]; !ok {
			out[k] = v
		}
	}
	if field, ok := caseInsensitiveFields[d]; ok {
		if v, isString := out[field].(string); isString {
			out[field] = strings.ToLower(v)
		}
	}
	return out
}

func sameDestinationConfig(d models.Destination, existing, candidate map[string]any, skip []string) bool {
	a, b := normalizeConfig(d, existing), normalizeConfig(d, candidate)
	for _, field := range skip {
		delete(a, field)
		delete(b, field)
	}
	return reflect.DeepEqual(dropNil(a), dropNil(b))
}

// dropNil treats an explicit null like an absent key, as deepEqualSkipFields does for undefined.
func dropNil(m map[string]any) map[string]any {
	for k, v := range m {
		if v == nil {
			delete(m, k)
		}
	}
	return m
}

// RecursiveConflicts previews which secrets would collide if a sync read every folder below a path.
func (s *Service) RecursiveConflicts(ctx context.Context, actor *auth.Identity, projectID, environment, secretPath, keySchema string) ([]Conflict, []FolderCount, error) {
	perm, err := s.deps.Permissions.ForProject(ctx, actor, projectID)
	if err != nil {
		return nil, nil, err
	}
	source := &Subject{Environment: environment, SecretPath: secretPath}
	if !perm.CanSync(ActionCreate, source) && !perm.CanSync(ActionEdit, source) {
		return nil, nil, errutil.Forbidden("You do not have permission to configure secret syncs at path \"%s\" in environment \"%s\".", secretPath, environment)
	}
	_, folder, err := s.deps.Folders.Find(ctx, projectID, environment, secretPath)
	if err != nil {
		return nil, nil, err
	}
	if folder == nil {
		return nil, nil, folderNotFound(secretPath, environment, projectID)
	}
	if err := s.assertCanReadSyncedFolders(ctx, perm, projectID, environment, *folder, true); err != nil {
		return nil, nil, err
	}
	folders, err := s.syncedFolders(ctx, projectID, environment, *folder, true)
	if err != nil {
		return nil, nil, err
	}
	return s.conflicts(ctx, projectID, environment, folders, keySchema)
}

func folderNotFound(secretPath, environment, projectID string) error {
	return errutil.BadRequest("Could not find folder with path \"%s\" in environment \"%s\" for project with ID \"%s\"", secretPath, environment, projectID)
}
