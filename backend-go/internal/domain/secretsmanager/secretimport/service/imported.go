package service

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"regexp"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/store"
	"github.com/infisical/api/internal/platform/auth"
)

// maxImportDepth is LEVEL_BREAK: imports nested deeper are not read.
const maxImportDepth = 10

var reservedImportPath = regexp.MustCompile(`/` + models.ReplicationFolderPrefix + `([a-f0-9-]{36})`)

// PathLookup names a folder by environment and path.
type PathLookup struct {
	EnvID uuid.UUID
	Path  string
}

// FolderResolver finds folders by path, one result per lookup, nil where there is none.
type FolderResolver interface {
	FindManyByPath(ctx context.Context, lookups []PathLookup) ([]*uuid.UUID, error)
}

// SharedSecret is a shared secret of an imported folder, still encrypted.
type SharedSecret struct {
	ID                    uuid.UUID
	FolderID              uuid.UUID
	Version               int
	Type                  string
	Key                   string
	EncryptedValue        []byte
	EncryptedComment      []byte
	SkipMultilineEncoding *bool
	CreatedAt             time.Time
	UpdatedAt             time.Time
	TagSlugs              []string
	RotationID            *uuid.UUID
}

type SecretReader interface {
	// SharedSecrets returns the shared secrets of the folders ordered by key.
	SharedSecrets(ctx context.Context, folderIDs []uuid.UUID) ([]SharedSecret, error)
}

type Decrypter interface {
	Decrypt(cipherText []byte) ([]byte, error)
}

type Ciphers interface {
	ProjectDecrypter(ctx context.Context, projectID string) (Decrypter, error)
}

type CrossProject interface {
	PlanAllowsSharing(ctx context.Context, orgID uuid.UUID) (bool, error)
	SharingAllowed(ctx context.Context, orgID uuid.UUID) (bool, error)
	// ProjectOrgID is nil when the project does not exist.
	ProjectOrgID(ctx context.Context, projectID string) (*uuid.UUID, error)
	// GrantedFolders returns which of the source folders are shared with targetProjectID.
	GrantedFolders(ctx context.Context, targetProjectID string, sourceFolderIDs []uuid.UUID) (map[uuid.UUID]bool, error)
}

// ReadLimits applies the secret read limits around load, which reports the count as it becomes known
// and returns the number of secrets read.
type ReadLimits interface {
	Load(ctx context.Context, sizeKey string, load func(reportSize func(int) error) (int, error)) error
}

type ImportedSecretsInput struct {
	ProjectID   string
	Environment string
	Path        string
}

// ImportedSecret is a decrypted secret read through an import.
type ImportedSecret struct {
	SharedSecret
	Environment string
	Value       string
	Comment     string
}

// ImportedFolder is one top-level import with the secrets read through it and the imports it reaches.
type ImportedFolder struct {
	SecretPath  string
	Environment store.SourceEnv
	FolderID    *uuid.UUID
	Secrets     []ImportedSecret
}

// ImportedSecrets reads the secrets of every import of the folder at the path, with their values.
func (s *Service) ImportedSecrets(ctx context.Context, actor *auth.Identity, in ImportedSecretsInput) ([]ImportedFolder, error) {
	ability, err := s.assert(ctx, actor, in.ProjectID, ActionRead, in.Environment, in.Path)
	if err != nil {
		return nil, err
	}
	folder, err := s.deps.Folders.FindByPath(ctx, in.ProjectID, in.Environment, in.Path)
	if err != nil || folder == nil {
		return []ImportedFolder{}, err
	}
	listed, err := s.deps.Imports.List(ctx, store.ListFilter{FolderID: folder.ID, ExcludeReplication: true})
	if err != nil {
		return nil, err
	}
	annotated, err := s.annotateCrossProject(ctx, actor.OrgID, in.ProjectID, listed)
	if err != nil {
		return nil, err
	}
	var readable []store.Listed
	for _, a := range annotated {
		if !a.AccessRevoked {
			readable = append(readable, a.Listed)
		}
	}
	decrypter, err := s.deps.Ciphers.ProjectDecrypter(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	r := importReader{s: s, ability: ability, projectID: in.ProjectID, orgID: actor.OrgID, decrypter: decrypter,
		rootFolderID: folder.ID, rootScope: accessScope{in.Environment, in.Path}}
	var out []ImportedFolder
	err = s.deps.ReadLimits.Load(ctx, importedSecretsSizeKey(in), func(reportSize func(int) error) (int, error) {
		out, err = r.read(ctx, readable, reportSize)
		if err != nil {
			return 0, err
		}
		total := 0
		for _, f := range out {
			total += len(f.Secrets)
		}
		return total, reportSize(total)
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// importedSecretsSizeKey is getImportedSecretsSizeKey("imports-raw", ...).
func importedSecretsSizeKey(in ImportedSecretsInput) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(struct {
		Kind        string `json:"kind"`
		Environment string `json:"environment"`
		SecretPath  string `json:"secretPath"`
	}{"imports-raw", in.Environment, in.Path})
	sum := sha256.Sum256(bytes.TrimSuffix(buf.Bytes(), []byte("\n")))
	return in.ProjectID + ":" + base64.RawURLEncoding.EncodeToString(sum[:])
}

// Annotated is an import with whether the project lost access to its cross-project source.
type Annotated struct {
	store.Listed
	AccessRevoked bool
}

// annotateCrossProject drops cross-project imports when the organization disallows sharing, and marks those
// whose source folder is no longer shared with the project.
func (s *Service) annotateCrossProject(ctx context.Context, orgID uuid.UUID, projectID string, imports []store.Listed) ([]Annotated, error) {
	var cross []store.Listed
	for _, imp := range imports {
		if imp.Source.ProjectID != projectID {
			cross = append(cross, imp)
		}
	}
	out := make([]Annotated, 0, len(imports))
	if len(cross) == 0 {
		for _, imp := range imports {
			out = append(out, Annotated{Listed: imp})
		}
		return out, nil
	}
	allowed, err := s.deps.CrossProject.SharingAllowed(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if !allowed {
		for _, imp := range imports {
			if imp.Source.ProjectID == projectID {
				out = append(out, Annotated{Listed: imp})
			}
		}
		return out, nil
	}
	lookups := make([]PathLookup, len(cross))
	for i, imp := range cross {
		lookups[i] = PathLookup{EnvID: imp.Source.ID, Path: imp.Import.ImportPath()}
	}
	folders, err := s.deps.SourceFolders.FindManyByPath(ctx, lookups)
	if err != nil {
		return nil, err
	}
	granted, err := s.deps.CrossProject.GrantedFolders(ctx, projectID, presentIDs(folders))
	if err != nil {
		return nil, err
	}
	revoked := map[uuid.UUID]bool{}
	for i, imp := range cross {
		if folders[i] == nil || !granted[*folders[i]] {
			revoked[imp.Import.ID()] = true
		}
	}
	for _, imp := range imports {
		out = append(out, Annotated{Listed: imp, AccessRevoked: revoked[imp.Import.ID()]})
	}
	return out, nil
}

func presentIDs(ids []*uuid.UUID) []uuid.UUID {
	out := []uuid.UUID{}
	for _, id := range ids {
		if id != nil {
			out = append(out, *id)
		}
	}
	return out
}

type accessScope struct {
	environment string
	secretPath  string
}

// resolvedImport is an import with a reserved (replication) import pointed back at the source it replicates.
type resolvedImport struct {
	store.Listed
	path     string
	source   store.SourceEnv
	reserved bool
}

type pendingLevel struct {
	imports []store.Listed
	depth   int
	// parent is where this level's secrets are appended.
	parent *[]ImportedSecret
}

type importReader struct {
	s            *Service
	ability      Ability
	projectID    string
	orgID        uuid.UUID
	decrypter    Decrypter
	rootFolderID uuid.UUID
	rootScope    accessScope
}

// read walks the imports level by level, as fnSecretsV2FromImports does. Only the first level becomes
// entries of the result and the second level's secrets are appended to their parent entry. A third level
// appends to a copy nothing returns, so its secrets are dropped; that is the TS behavior clients see.
func (r importReader) read(ctx context.Context, roots []store.Listed, reportSize func(int) error) ([]ImportedFolder, error) {
	seen := map[string]bool{}
	loaded := 0
	decrypters := map[string]Decrypter{}
	var out []*ImportedFolder
	stack := []pendingLevel{{imports: roots}}
	for len(stack) > 0 {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		level := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if level.depth > maxImportDepth {
			continue
		}
		var unique []store.Listed
		inBatch := map[string]bool{}
		for _, imp := range level.imports {
			key := uniqueKey(imp.Source.Slug, imp.Import.ImportPath())
			if seen[key] || inBatch[key] {
				continue
			}
			inBatch[key] = true
			unique = append(unique, imp)
		}
		if len(unique) == 0 {
			continue
		}
		lookups := make([]PathLookup, len(unique))
		for i, imp := range unique {
			lookups[i] = PathLookup{EnvID: imp.Source.ID, Path: imp.Import.ImportPath()}
		}
		folders, err := r.s.deps.SourceFolders.FindManyByPath(ctx, lookups)
		if err != nil {
			return nil, err
		}
		folderIDs := presentIDs(folders)
		if len(folderIDs) == 0 {
			continue
		}
		// Keyed by the looked-up environment and path, so a reserved import, which is looked up by its
		// own path but resolved to the replicated source, finds no source folder here.
		folderBySource := map[string]uuid.UUID{}
		for i, id := range folders {
			key := sourceKey(lookups[i].EnvID, lookups[i].Path)
			if _, ok := folderBySource[key]; id != nil && !ok {
				folderBySource[key] = *id
			}
		}

		secrets, err := r.s.deps.Secrets.SharedSecrets(ctx, folderIDs)
		if err != nil {
			return nil, err
		}
		loaded += len(secrets)
		if err := reportSize(loaded); err != nil {
			return nil, err
		}
		secretsByFolder := map[uuid.UUID][]SharedSecret{}
		for _, sec := range secrets {
			secretsByFolder[sec.FolderID] = append(secretsByFolder[sec.FolderID], sec)
		}

		resolved, err := r.resolveReserved(ctx, unique)
		if err != nil {
			return nil, err
		}
		for _, imp := range resolved {
			seen[uniqueKey(imp.source.Slug, imp.path)] = true
		}
		granted, err := r.crossProjectGrants(ctx, resolved, folderBySource, decrypters)
		if err != nil {
			return nil, err
		}
		deeper, err := r.s.deps.Imports.ListReadable(ctx, folderIDs)
		if err != nil {
			return nil, err
		}
		deeperByFolder := map[uuid.UUID][]store.Listed{}
		for _, imp := range deeper {
			deeperByFolder[imp.Import.FolderID()] = append(deeperByFolder[imp.Import.FolderID()], imp)
		}

		firstLevel := len(out) == 0
		for i, imp := range resolved {
			sourceFolder, hasSource := folderBySource[sourceKey(imp.source.ID, imp.path)]
			crossProject := !imp.reserved && imp.source.ProjectID != r.projectID
			if crossProject && (!hasSource || !granted[sourceFolder]) {
				continue
			}
			scope := accessScope{imp.source.Slug, imp.path}
			decrypter := r.decrypter
			if crossProject {
				if imp.Import.FolderID() == r.rootFolderID {
					scope = r.rootScope
				}
				if d, ok := decrypters[imp.source.ProjectID]; ok {
					decrypter = d
				}
			}
			visible := []ImportedSecret{}
			if folders[i] != nil {
				for _, sec := range secretsByFolder[*folders[i]] {
					if !r.ability.CanReadSecretValue(scope.environment, scope.secretPath, sec.Key, sec.TagSlugs) {
						continue
					}
					value, err := decryptString(decrypter, sec.EncryptedValue)
					if err != nil {
						return nil, err
					}
					comment, err := decryptString(decrypter, sec.EncryptedComment)
					if err != nil {
						return nil, err
					}
					visible = append(visible, ImportedSecret{SharedSecret: sec, Environment: imp.source.Slug, Value: value, Comment: comment})
				}
			}

			target := &visible
			var entry *ImportedFolder
			if firstLevel {
				entry = &ImportedFolder{SecretPath: imp.path, Environment: imp.source, FolderID: folders[i], Secrets: visible}
				target = &entry.Secrets
			}
			if children := deeperByFolder[sourceFolder]; hasSource && !crossProject && len(children) > 0 {
				stack = append(stack, pendingLevel{imports: children, depth: level.depth + 1, parent: target})
			}
			if firstLevel {
				out = append(out, entry)
			} else {
				*level.parent = append(*level.parent, visible...)
			}
		}
	}
	result := make([]ImportedFolder, len(out))
	for i, f := range out {
		result[i] = *f
	}
	return result, nil
}

func sourceKey(envID uuid.UUID, path string) string { return envID.String() + "-" + path }

func uniqueKey(envSlug, path string) string { return envSlug + "=" + path }

func decryptString(d Decrypter, cipherText []byte) (string, error) {
	if len(cipherText) == 0 {
		return "", nil
	}
	plain, err := d.Decrypt(cipherText)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

// resolveReserved points each reserved import at the source of the replication import it belongs to.
func (r importReader) resolveReserved(ctx context.Context, imports []store.Listed) ([]resolvedImport, error) {
	out := make([]resolvedImport, len(imports))
	var referenced []uuid.UUID
	for i, imp := range imports {
		out[i] = resolvedImport{Listed: imp, path: imp.Import.ImportPath(), source: imp.Source, reserved: imp.Import.IsReserved()}
		if id, ok := reservedImportID(imp); ok {
			referenced = append(referenced, id)
		}
	}
	if len(referenced) == 0 {
		return out, nil
	}
	sources, err := r.s.deps.Imports.FindManyWithSource(ctx, referenced)
	if err != nil {
		return nil, err
	}
	byID := map[uuid.UUID]store.Listed{}
	for _, src := range sources {
		byID[src.Import.ID()] = src
	}
	for i, imp := range imports {
		id, ok := reservedImportID(imp)
		if !ok {
			continue
		}
		if src, found := byID[id]; found {
			out[i].path = src.Import.ImportPath()
			out[i].source = store.SourceEnv{ID: src.Source.ID, Slug: src.Source.Slug, Name: src.Source.Name, ProjectID: src.Source.ProjectID}
		}
	}
	return out, nil
}

func reservedImportID(imp store.Listed) (uuid.UUID, bool) {
	if !imp.Import.IsReserved() {
		return uuid.Nil, false
	}
	m := reservedImportPath.FindStringSubmatch(imp.Import.ImportPath())
	if m == nil {
		return uuid.Nil, false
	}
	id, err := uuid.Parse(m[1])
	return id, err == nil
}

// crossProjectGrants returns the source folders shared with the project among the batch's cross-project
// imports, loading a decrypter for each source project with a grant.
func (r importReader) crossProjectGrants(ctx context.Context, imports []resolvedImport, folderBySource map[string]uuid.UUID, decrypters map[string]Decrypter) (map[uuid.UUID]bool, error) {
	allowed, err := r.s.deps.CrossProject.SharingAllowed(ctx, r.orgID)
	if err != nil || !allowed {
		return map[uuid.UUID]bool{}, err
	}
	sourceProject := map[uuid.UUID]string{}
	var folderIDs []uuid.UUID
	for _, imp := range imports {
		if imp.reserved || imp.source.ProjectID == r.projectID {
			continue
		}
		if id, ok := folderBySource[sourceKey(imp.source.ID, imp.path)]; ok {
			folderIDs = append(folderIDs, id)
			sourceProject[id] = imp.source.ProjectID
		}
	}
	if len(folderIDs) == 0 {
		return map[uuid.UUID]bool{}, nil
	}
	granted, err := r.s.deps.CrossProject.GrantedFolders(ctx, r.projectID, folderIDs)
	if err != nil {
		return nil, err
	}
	for id := range granted {
		projectID := sourceProject[id]
		if _, ok := decrypters[projectID]; ok || projectID == "" {
			continue
		}
		d, err := r.s.deps.Ciphers.ProjectDecrypter(ctx, projectID)
		if err != nil {
			return nil, err
		}
		decrypters[projectID] = d
	}
	return granted, nil
}
