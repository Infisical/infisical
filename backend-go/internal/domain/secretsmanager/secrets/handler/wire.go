package handler

import (
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
)

const timestampLayout = "2006-01-02T15:04:05.000Z"

// SecretRaw is secretRawSchema in the TS routes.
type SecretRaw struct {
	ID                       string             `json:"id"`
	UnderscoreID             string             `json:"_id"`
	Workspace                string             `json:"workspace"`
	Environment              string             `json:"environment"`
	Version                  int                `json:"version"`
	Type                     string             `json:"type"`
	SecretKey                string             `json:"secretKey"`
	SecretValue              string             `json:"secretValue"`
	SecretComment            string             `json:"secretComment"`
	SecretReminderNote       *string            `json:"secretReminderNote,omitempty"`
	SecretReminderRepeatDays *int               `json:"secretReminderRepeatDays,omitempty"`
	SkipMultilineEncoding    *bool              `json:"skipMultilineEncoding,omitempty"`
	CreatedAt                string             `json:"createdAt"`
	UpdatedAt                string             `json:"updatedAt"`
	IsRotatedSecret          *bool              `json:"isRotatedSecret,omitempty"`
	RotationID               *string            `json:"rotationId,omitempty"`
	SecretPath               *string            `json:"secretPath,omitempty"`
	SecretValueHidden        bool               `json:"secretValueHidden"`
	SecretMetadata           []ResourceMetadata `json:"secretMetadata,omitempty"`
	Tags                     []SecretTag        `json:"tags,omitempty"`
}

// ImportSecretRaw is a secret inside an import of a list response.
type ImportSecretRaw struct {
	ID                    string             `json:"id"`
	UnderscoreID          string             `json:"_id"`
	Workspace             string             `json:"workspace"`
	Environment           string             `json:"environment"`
	Version               int                `json:"version"`
	Type                  string             `json:"type"`
	SecretKey             string             `json:"secretKey"`
	SecretValue           string             `json:"secretValue"`
	SecretComment         string             `json:"secretComment"`
	SkipMultilineEncoding *bool              `json:"skipMultilineEncoding,omitempty"`
	IsRotatedSecret       *bool              `json:"isRotatedSecret,omitempty"`
	RotationID            *string            `json:"rotationId,omitempty"`
	SecretValueHidden     bool               `json:"secretValueHidden"`
	SecretMetadata        []ResourceMetadata `json:"secretMetadata,omitempty"`
}

type SecretImport struct {
	SecretPath  string            `json:"secretPath"`
	Environment string            `json:"environment"`
	FolderID    *string           `json:"folderId,omitempty"`
	Secrets     []ImportSecretRaw `json:"secrets"`
}

type SecretTag struct {
	ID    string  `json:"id"`
	Slug  string  `json:"slug"`
	Color *string `json:"color,omitempty"`
	Name  string  `json:"name"`
}

type ResourceMetadata struct {
	Key         string `json:"key"`
	Value       string `json:"value"`
	IsEncrypted bool   `json:"isEncrypted"`
}

func toMetadata(in []service.DecryptedMetadata) []ResourceMetadata {
	out := make([]ResourceMetadata, 0, len(in))
	for _, m := range in {
		out = append(out, ResourceMetadata{Key: m.Key, Value: m.Value, IsEncrypted: m.IsEncrypted})
	}
	return out
}

func rotation(sec *service.Secret) (*bool, *string) {
	rotated := sec.IsRotatedSecret()
	if !rotated {
		return &rotated, nil
	}
	id := sec.GetRotationID().String()
	return &rotated, &id
}

func toSecretRaw(ps *service.ProcessedSecret, projectID string) SecretRaw {
	sec := ps.Secret
	tags := make([]SecretTag, 0, len(sec.Tags))
	for _, tag := range sec.Tags {
		t := SecretTag{ID: tag.ID.String(), Slug: tag.Slug, Name: tag.Slug}
		if tag.Color.Valid {
			color := tag.Color.V
			t.Color = &color
		}
		tags = append(tags, t)
	}
	rotated, rotationID := rotation(sec)
	path := ps.SecretPath
	raw := SecretRaw{
		ID: sec.ID.String(), UnderscoreID: sec.ID.String(), Workspace: projectID, Environment: ps.Environment,
		Version: int(sec.Version), Type: sec.Type, SecretKey: sec.Key, SecretValue: ps.Value, SecretComment: ps.Comment,
		SecretPath: &path, CreatedAt: sec.CreatedAt.UTC().Format(timestampLayout), UpdatedAt: sec.UpdatedAt.UTC().Format(timestampLayout),
		SecretValueHidden: ps.ValueHidden, Tags: tags, SecretMetadata: toMetadata(ps.Metadata),
		IsRotatedSecret: rotated, RotationID: rotationID,
	}
	if sec.SkipMultilineEncoding.Valid {
		skip := sec.SkipMultilineEncoding.V
		raw.SkipMultilineEncoding = &skip
	}
	if sec.ReminderNote.Valid {
		note := sec.ReminderNote.V
		raw.SecretReminderNote = &note
	}
	if sec.ReminderRepeatDays.Valid {
		days := int(sec.ReminderRepeatDays.V)
		raw.SecretReminderRepeatDays = &days
	}
	return raw
}

func toImportSecretRaw(ps *service.ProcessedSecret, projectID string) ImportSecretRaw {
	sec := ps.Secret
	rotated, rotationID := rotation(sec)
	raw := ImportSecretRaw{
		ID: sec.ID.String(), UnderscoreID: sec.ID.String(), Workspace: projectID, Environment: ps.Environment,
		Version: int(sec.Version), Type: sec.Type, SecretKey: sec.Key, SecretValue: ps.Value, SecretComment: ps.Comment,
		SecretValueHidden: ps.ValueHidden, SecretMetadata: toMetadata(ps.Metadata), IsRotatedSecret: rotated, RotationID: rotationID,
	}
	if sec.SkipMultilineEncoding.Valid {
		skip := sec.SkipMultilineEncoding.V
		raw.SkipMultilineEncoding = &skip
	}
	return raw
}

func toSecretRaws(secrets []service.ProcessedSecret, projectID string) []SecretRaw {
	out := make([]SecretRaw, 0, len(secrets))
	for i := range secrets {
		out = append(out, toSecretRaw(&secrets[i], projectID))
	}
	return out
}

// toImports groups imported secrets under the direct imports (depth 0) whose chain brought them in.
func toImports(result *service.ListSecretsResult, projectID string) []SecretImport {
	byImport := make(map[string][]*service.ProcessedSecret)
	for i := range result.ImportedSecrets {
		sec := &result.ImportedSecrets[i]
		key := sec.ImportEnvironment + ":" + sec.ImportPath
		byImport[key] = append(byImport[key], sec)
	}
	imports := make([]SecretImport, 0)
	var current *SecretImport
	for i := range result.Imports {
		imp := &result.Imports[i]
		env, _ := result.FolderLookup.GetEnvSlug(imp.EnvID)
		secrets := byImport[env+":"+imp.Path]
		if imp.Depth == 0 {
			folderID := imp.FolderID.String()
			imports = append(imports, SecretImport{
				SecretPath: imp.Path, Environment: env, FolderID: &folderID, Secrets: make([]ImportSecretRaw, 0, len(secrets)),
			})
			current = &imports[len(imports)-1]
		}
		if current != nil {
			for _, sec := range secrets {
				current.Secrets = append(current.Secrets, toImportSecretRaw(sec, projectID))
			}
		}
	}
	return imports
}
