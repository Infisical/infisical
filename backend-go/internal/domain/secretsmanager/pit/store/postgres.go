package store

import (
	"context"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

// sharedVersion keeps folder changes and changes to shared secret versions, dropping personal overrides.
const sharedVersion = `(v.id IS NULL OR (v.type = 'shared' AND v."userId" IS NULL))`

// personalOnlyCommitIDs runs as its own query: inlined as a subquery it raises the plan cost of every list and
// search enough to trigger JIT.
func (s *postgres) personalOnlyCommitIDs(ctx context.Context, q pg.Querier, folderID uuid.UUID) ([]uuid.UUID, error) {
	rows, err := q.Query(ctx, `SELECT DISTINCT c."folderCommitId"
		FROM secret_versions_v2 v
		JOIN folder_commit_changes c ON c."secretVersionId" = v.id
		WHERE v."folderId" = @folderId AND (v.type <> 'shared' OR v."userId" IS NOT NULL)
		AND NOT EXISTS (
			SELECT 1 FROM folder_commit_changes sc
			LEFT JOIN secret_versions_v2 sv ON sv.id = sc."secretVersionId"
			WHERE sc."folderCommitId" = c."folderCommitId"
			AND (sv.id IS NULL OR (sv.type = 'shared' AND sv."userId" IS NULL)))`, pgx.NamedArgs{"folderId": folderID})
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[uuid.UUID])
}

func (s *postgres) CountByFolder(ctx context.Context, folderID uuid.UUID) (int, error) {
	q := s.conn.Reader(pgtx.Replica)
	excluded, err := s.personalOnlyCommitIDs(ctx, q, folderID)
	if err != nil {
		return 0, errutil.DatabaseErr("Failed to count folder commits").WithErrf("pit.CountByFolder(folder=%s): %w", folderID, err)
	}
	var n int
	if err := q.QueryRow(ctx, `SELECT COUNT(*) FROM folder_commits fc WHERE fc."folderId" = @folderId AND fc.id <> ALL(@excluded)`,
		pgx.NamedArgs{"folderId": folderID, "excluded": excluded}).Scan(&n); err != nil {
		return 0, errutil.DatabaseErr("Failed to count folder commits").WithErrf("pit.CountByFolder(folder=%s): %w", folderID, err)
	}
	return n, nil
}

// escapeLike escapes the LIKE wildcards so a search term matches literally.
func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

func (s *postgres) ListByFolder(ctx context.Context, folderID uuid.UUID, opts models.ListOptions) (*models.Page, error) {
	wrap := func(err error) error {
		return errutil.DatabaseErr("Failed to list folder commits").WithErrf("pit.ListByFolder(folder=%s): %w", folderID, err)
	}
	q := s.conn.Reader(pgtx.Replica)
	excluded, err := s.personalOnlyCommitIDs(ctx, q, folderID)
	if err != nil {
		return nil, wrap(err)
	}
	args := pgx.NamedArgs{"folderId": folderID, "excluded": excluded}
	where := `fc."folderId" = @folderId AND fc.id <> ALL(@excluded)`
	if opts.ActorType != "" {
		where += ` AND fc."actorType" = @actorType`
		args["actorType"] = opts.ActorType
	}
	if opts.ActorID != "" {
		where += ` AND fc."actorMetadata" ->> 'id' = @actorId`
		args["actorId"] = opts.ActorID
	}
	if opts.Search != "" {
		escaped := escapeLike(opts.Search)
		args["pattern"] = "%" + escaped + "%"
		args["prefix"] = escaped + "%"
		// The UI shows the first 8 characters of the commit id and labels the author by email, else name, else actor type.
		where += ` AND (fc.message ILIKE @pattern
			OR fc.id::text ILIKE @prefix
			OR COALESCE(NULLIF(fc."actorMetadata" ->> 'email', ''), NULLIF(fc."actorMetadata" ->> 'name', ''), fc."actorType") ILIKE @pattern
			OR EXISTS (SELECT 1 FROM folder_commit_changes c
				LEFT JOIN secret_versions_v2 v ON v.id = c."secretVersionId"
				LEFT JOIN secret_folder_versions f ON f.id = c."folderVersionId"
				WHERE c."folderCommitId" = fc.id AND ` + sharedVersion + `
				AND (v.key ILIKE @pattern OR f.name ILIKE @pattern)))`
	}

	page := &models.Page{Commits: []models.Commit{}}
	if err := q.QueryRow(ctx, `SELECT COUNT(*) FROM folder_commits fc WHERE `+where, args).Scan(&page.Total); err != nil {
		return nil, wrap(err)
	}
	order := "DESC"
	if opts.Sort == models.SortAsc {
		order = "ASC"
	}
	args["limit"], args["offset"] = opts.Limit, opts.Offset
	rows, err := q.Query(ctx, `SELECT fc.id, fc."commitId", fc."folderId", fc."envId", fc."actorType", fc."actorMetadata", fc.message,
		fc."createdAt", fc."updatedAt"
		FROM folder_commits fc WHERE `+where+` ORDER BY fc."createdAt" `+order+` LIMIT @limit OFFSET @offset`, args)
	if err != nil {
		return nil, wrap(err)
	}
	commits, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.Commit, error) {
		var c models.Commit
		err := r.Scan(&c.ID, &c.CommitID, &c.FolderID, &c.EnvID, &c.ActorType, &c.ActorMetadata, &c.Message, &c.CreatedAt, &c.UpdatedAt)
		return c, err
	})
	if err != nil {
		return nil, wrap(err)
	}
	if len(commits) == 0 {
		return page, nil
	}
	ids := make([]uuid.UUID, len(commits))
	byID := make(map[uuid.UUID]int, len(commits))
	for i, c := range commits {
		ids[i], byID[c.ID] = c.ID, i
	}
	// Counted in the database: one commit can carry tens of thousands of changes and only the totals are needed.
	rows, err = q.Query(ctx, `SELECT c."folderCommitId", c."changeType", c."isUpdate",
		COUNT(*) FILTER (WHERE c."secretVersionId" IS NOT NULL), COUNT(*) FILTER (WHERE c."folderVersionId" IS NOT NULL), COUNT(*)
		FROM folder_commit_changes c
		LEFT JOIN secret_versions_v2 v ON v.id = c."secretVersionId"
		WHERE c."folderCommitId" = ANY(@ids) AND `+sharedVersion+`
		GROUP BY c."folderCommitId", c."changeType", c."isUpdate"`, pgx.NamedArgs{"ids": ids})
	if err != nil {
		return nil, wrap(err)
	}
	var commitID uuid.UUID
	var cc models.ChangeCount
	if _, err := pgx.ForEachRow(rows, []any{&commitID, &cc.ChangeType, &cc.IsUpdate, &cc.SecretCount, &cc.FolderCount, &cc.TotalCount}, func() error {
		commits[byID[commitID]].ChangeCounts = append(commits[byID[commitID]].ChangeCounts, cc)
		return nil
	}); err != nil {
		return nil, wrap(err)
	}
	page.Commits = commits
	page.HasMore = opts.Offset+opts.Limit < page.Total
	return page, nil
}

func (s *postgres) ListAuthors(ctx context.Context, folderID uuid.UUID) ([]models.Author, error) {
	wrap := func(err error) error {
		return errutil.DatabaseErr("Failed to list folder commit authors").WithErrf("pit.ListAuthors(folder=%s): %w", folderID, err)
	}
	q := s.conn.Reader(pgtx.Replica)
	excluded, err := s.personalOnlyCommitIDs(ctx, q, folderID)
	if err != nil {
		return nil, wrap(err)
	}
	// DISTINCT ON keeps each author's most recent name, so a renamed user is labelled with what it is called now.
	rows, err := q.Query(ctx, `SELECT DISTINCT ON (fc."actorType", fc."actorMetadata" ->> 'id')
		fc."actorType", fc."actorMetadata" ->> 'id', fc."actorMetadata" ->> 'name'
		FROM folder_commits fc WHERE fc."folderId" = @folderId AND fc.id <> ALL(@excluded)
		ORDER BY fc."actorType", fc."actorMetadata" ->> 'id', fc."createdAt" DESC`, pgx.NamedArgs{"folderId": folderID, "excluded": excluded})
	if err != nil {
		return nil, wrap(err)
	}
	authors, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (models.Author, error) {
		var a models.Author
		err := r.Scan(&a.ActorType, &a.ActorID, &a.Name)
		return a, err
	})
	if err != nil {
		return nil, wrap(err)
	}
	return authors, nil
}
