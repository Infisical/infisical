package service

import (
	"context"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ListedVersionView is a version of a secret as the actor may see it.
type ListedVersionView struct {
	models.ListedVersion
	ProjectID   string
	Environment string
	Value       string
	Comment     string
	ValueHidden bool
}

type ListVersionsInput struct {
	SecretID string
	Limit    int
	Offset   int
}

// parseStoredID turns an id the TS backend hands to Postgres unchecked; Postgres rejects a malformed one.
func parseStoredID(raw, what string) (uuid.UUID, error) {
	id, err := uuid.Parse(raw)
	if err != nil {
		return uuid.Nil, errutil.DatabaseErr("Failed to find %s", what).WithErrf("pit.parseStoredID(%q): %w", raw, err)
	}
	return id, nil
}

func (s *Service) ListSecretVersions(ctx context.Context, actor *auth.Identity, in ListVersionsInput) ([]ListedVersionView, error) {
	secretID, err := parseStoredID(in.SecretID, "secret")
	if err != nil {
		return nil, err
	}
	secret, err := s.deps.Commits.FindSecret(ctx, secretID)
	if err != nil {
		return nil, err
	}
	if secret == nil {
		return nil, errutil.NotFound("Secret with ID '%s' not found", in.SecretID)
	}
	if secret.ProjectID == nil {
		return nil, errutil.NotFound("Folder with ID '%s' not found", secret.FolderID)
	}
	projectID := *secret.ProjectID
	loc, err := s.deps.Folders.Locate(ctx, projectID, secret.FolderID)
	if err != nil {
		return nil, err
	}
	if loc == nil {
		return nil, errutil.NotFound("Folder with ID '%s' not found", secret.FolderID)
	}
	access, err := s.deps.Permission.ProjectAccess(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if !access.CanReadCommits(loc.EnvSlug, loc.Path) {
		return nil, errutil.Forbidden("You do not have permission to read secret versions")
	}
	if secret.BelongsToOtherUser(actor.ActorID) {
		return nil, errutil.Forbidden("You are not allowed to access this secret")
	}
	decrypter, err := s.deps.Ciphers.ProjectDecrypter(ctx, projectID)
	if err != nil {
		return nil, err
	}
	versions, err := s.deps.Commits.ListSecretVersions(ctx, secretID, in.Limit, in.Offset)
	if err != nil {
		return nil, err
	}
	out := make([]ListedVersionView, 0, len(versions))
	for _, v := range versions {
		plain, err := decryptVersion(decrypter, v.SecretVersion)
		if err != nil {
			return nil, err
		}
		// a version keeps the name and tags it was written with, so the secret as it is now must allow the read too
		hidden := !access.CanReadSecretValue(loc.EnvSlug, loc.Path, v.Key, v.TagSlugs) ||
			!access.CanReadSecretValue(loc.EnvSlug, loc.Path, secret.Key, secret.TagSlugs)
		view := ListedVersionView{ListedVersion: v, ProjectID: projectID, Environment: loc.EnvSlug,
			Value: plain.Value, Comment: plain.Comment, ValueHidden: hidden}
		if hidden && !v.UnmaskedFor(actor.ActorID) {
			view.Value = HiddenSecretValue
		}
		out = append(out, view)
	}
	return out, nil
}

// RedactedVersion is a redacted version and where its secret lives, for the audit log.
type RedactedVersion struct {
	Version     models.VersionRecord
	ProjectID   string
	Environment string
	SecretPath  string
	SecretKey   string
	SecretID    uuid.UUID
}

func (s *Service) RedactSecretVersion(ctx context.Context, actor *auth.Identity, rawVersionID string) (*RedactedVersion, error) {
	versionID, err := parseStoredID(rawVersionID, "secret version")
	if err != nil {
		return nil, err
	}
	version, err := s.deps.Commits.FindVersion(ctx, versionID)
	if err != nil {
		return nil, err
	}
	if version == nil {
		return nil, errutil.NotFound("Secret version with ID '%s' not found", rawVersionID)
	}
	secret, err := s.deps.Commits.FindSecret(ctx, version.SecretID)
	if err != nil {
		return nil, err
	}
	if secret == nil {
		return nil, errutil.NotFound("Secret with ID '%s' not found", version.SecretID)
	}
	var loc *Location
	if version.ProjectID != nil {
		if loc, err = s.deps.Folders.Locate(ctx, *version.ProjectID, version.FolderID); err != nil {
			return nil, err
		}
	}
	if loc == nil {
		return nil, errutil.NotFound("Folder path for folder with ID '%s' not found", version.FolderID)
	}
	projectID := *version.ProjectID
	access, err := s.deps.Permission.ProjectAccess(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if !access.CanEditSecret(loc.EnvSlug, loc.Path, secret.Key, secret.TagSlugs) {
		return nil, errutil.Forbidden("You are not allowed to edit on secrets").WithName("PermissionDenied")
	}
	if secret.BelongsToOtherUser(actor.ActorID) {
		return nil, errutil.Forbidden("You are not allowed to access this secret")
	}
	if version.IsRedacted {
		return nil, errutil.BadRequest("Secret version with ID '%s' is already redacted", rawVersionID)
	}
	latest, err := s.deps.Commits.LatestVersion(ctx, version.FolderID, version.SecretID)
	if err != nil {
		return nil, err
	}
	if latest == nil {
		return nil, errutil.BadRequest("Failed to find latest version")
	}
	if version.IsLatest(*latest) {
		return nil, errutil.BadRequest("Cannot redact the latest version")
	}
	encrypter, err := s.deps.Ciphers.ProjectEncrypter(ctx, projectID)
	if err != nil {
		return nil, err
	}
	// an empty value is still encrypted so that reading the version back decrypts cleanly
	emptyValue, err := encrypter.Encrypt([]byte{})
	if err != nil {
		return nil, errutil.InternalServer("Failed to encrypt secret version").WithErrf("pit.RedactSecretVersion(id=%s): %w", versionID, err)
	}
	redaction := models.Redaction{EncryptedValue: emptyValue, At: time.Now().UTC(), ByUserID: actor.ActorID}
	var redacted *models.VersionRecord
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if redacted, err = st.RedactVersion(ctx, versionID, redaction); err != nil {
			return err
		}
		if redacted == nil {
			return errutil.NotFound("Secret version with ID '%s' not found", rawVersionID)
		}
		return s.redactReplicas(ctx, st, versionID, redaction)
	})
	if err != nil {
		return nil, err
	}
	return &RedactedVersion{Version: *redacted, ProjectID: projectID, Environment: loc.EnvSlug, SecretPath: loc.Path,
		SecretKey: secret.Key, SecretID: secret.ID}, nil
}

// redactReplicas follows parentVersionId to the copies secret replication made of a version.
func (s *Service) redactReplicas(ctx context.Context, st store.Store, rootID uuid.UUID, r models.Redaction) error {
	visited := map[uuid.UUID]bool{}
	parents := []uuid.UUID{rootID}
	for depth := 0; len(parents) > 0; depth++ {
		if depth >= models.MaxRedactionDepth {
			if s.logger != nil {
				s.logger.WarnContext(ctx, "Max redaction depth reached, stopping cascade", "versionId", rootID, "depth", depth)
			}
			return nil
		}
		children, err := st.ChildVersions(ctx, parents)
		if err != nil {
			return err
		}
		parents = parents[:0:0]
		var toRedact []uuid.UUID
		for _, c := range children {
			if visited[c.ID] {
				continue
			}
			visited[c.ID] = true
			parents = append(parents, c.ID)
			if !c.IsRedacted {
				toRedact = append(toRedact, c.ID)
			}
		}
		if len(toRedact) > 0 {
			if err := st.RedactVersions(ctx, toRedact, r); err != nil {
				return err
			}
		}
	}
	return nil
}
