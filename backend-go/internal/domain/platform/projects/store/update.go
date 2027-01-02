package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (s *postgres) FindVersion(ctx context.Context, id string) (*models.Revision, error) {
	var v models.Revision
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT "updatedAt", "deleteAfter" FROM projects WHERE id = @id`, pgx.NamedArgs{"id": id}).Scan(&v.UpdatedAt, &v.DeleteAfter)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to load project version").WithErr(err)
	}
	return &v, nil
}

func (s *postgres) Update(ctx context.Context, id string, u *models.Update) (*models.Project, error) {
	args := pgx.NamedArgs{"id": id}
	set := []string{`"updatedAt" = now()`}
	add := func(key string, value any) {
		set = append(set, `"`+key+`" = @`+key)
		args[key] = value
	}
	addString := func(key string, v *string) {
		if v != nil {
			add(key, *v)
		}
	}
	addBool := func(key string, v *bool) {
		if v != nil {
			add(key, *v)
		}
	}
	addInt := func(key string, v *int) {
		if v != nil {
			add(key, *v)
		}
	}
	addString("name", u.Name)
	addString("description", u.Description)
	addString("slug", u.Slug)
	addString("defaultMembershipRole", u.DefaultMembershipRole)
	addBool("autoCapitalization", u.AutoCapitalization)
	addBool("enforceCapitalization", u.AutoCapitalization)
	addBool("hasDeleteProtection", u.HasDeleteProtection)
	addBool("secretSharing", u.SecretSharing)
	addBool("showSnapshotsLegacy", u.ShowSnapshotsLegacy)
	addBool("enforceEncryptedSecretManagerSecretMetadata", u.EnforceEncryptedSecretManagerSecretMetadata)
	if u.SecretDetectionIgnoreValues != nil {
		add("secretDetectionIgnoreValues", u.SecretDetectionIgnoreValues)
	}
	addInt("pitVersionLimit", u.PitVersionLimit)
	addInt("auditLogsRetentionDays", u.AuditLogsRetentionDays)

	rows, err := s.conn.Writer().Query(ctx, `UPDATE projects p SET `+strings.Join(set, ", ")+` WHERE id = @id AND "deleteAfter" IS NULL RETURNING `+columns, args)
	project, err := one(rows, err, "projects.Update")
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		if pgErr.Code == "22001" {
			return nil, errutil.BadRequest("One or more fields exceed the allowed length. Please shorten and try again.")
		}
		if pgErr.Code == "23505" && u.Slug != nil {
			var orgID string
			var deleted *time.Time
			err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT a."orgId", b."deleteAfter" FROM projects a JOIN projects b ON a."orgId" = b."orgId" WHERE a.id = @id AND b.slug = @slug`, pgx.NamedArgs{"id": id, "slug": *u.Slug}).Scan(&orgID, &deleted)
			if err == nil {
				if err := models.AssertSlugFree(*u.Slug, deleted, time.Now()); err != nil {
					return nil, err
				}
			}
			return nil, errutil.BadRequest(`Failed to update project. A project with the slug "%s" already exists in your organization. Please choose a different slug.`, *u.Slug)
		}
	}
	return project, err
}
