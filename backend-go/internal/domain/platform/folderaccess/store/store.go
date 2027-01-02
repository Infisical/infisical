package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var ErrDuplicate = errors.New("folder grant already exists")

type Store interface {
	FindFolder(context.Context, string, string, string) (*models.Folder, error)
	ListGrants(context.Context, string, access.Actor) ([]*models.Grant, error)
	LockGrant(context.Context, string, uuid.UUID, access.Actor) (*models.Grant, error)
	Insert(context.Context, *models.Grant) (*models.Grant, error)
	Save(context.Context, *models.Grant) (*models.Grant, error)
	Delete(context.Context, *models.Grant) error
	BumpFolderVersion(context.Context, string) error
}

type postgres struct {
	conn     pgtx.Conn
	counters *keystore.PgKeyValueStore
}

func NewPostgres(conn pgtx.Conn, counters *keystore.PgKeyValueStore) Store {
	return &postgres{conn, counters}
}

func (s *postgres) FindFolder(ctx context.Context, project, environment, path string) (*models.Folder, error) {
	const query = `WITH RECURSIVE folders AS (
 SELECT f.id,f."envId",'/'::text AS path,COALESCE(f."isReserved",false) AS reserved
 FROM secret_folders f JOIN project_environments e ON e.id=f."envId"
 WHERE e."projectId"=@project AND e.slug=@environment AND e."deleteAfter" IS NULL AND f."parentId" IS NULL
 UNION ALL
 SELECT f.id,f."envId",rtrim(p.path,'/')||'/'||f.name,COALESCE(f."isReserved",false)
 FROM secret_folders f JOIN folders p ON p.id=f."parentId" AND p."envId"=f."envId"
 WHERE left(@path,length(rtrim(p.path,'/')||'/'||f.name)+1)=(rtrim(p.path,'/')||'/'||f.name||'/')
 OR @path=(rtrim(p.path,'/')||'/'||f.name)
 ) SELECT id,reserved FROM folders WHERE path=@path`
	f := models.Folder{Environment: environment, Path: path}
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, query, pgx.NamedArgs{"project": project, "environment": environment, "path": path}).Scan(&f.ID, &f.Reserved)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find by secret path").WithErr(err)
	}
	return &f, nil
}

const grantColumns = `id,name,"folderId",role,COALESCE("appliesToSubfolders",false),
 "isTemporary","temporaryRange","temporaryAccessStartTime","temporaryAccessEndTime","createdAt","updatedAt"`
const grantSelect = `ap.id,ap.name,ap."folderId",ap.role,COALESCE(ap."appliesToSubfolders",false),
 ap."isTemporary",ap."temporaryRange",ap."temporaryAccessStartTime",ap."temporaryAccessEndTime",ap."createdAt",ap."updatedAt"`
const holderFilter = `(("actorUserId"=@actor AND @kind='user') OR ("actorIdentityId"=@actor AND @kind='identity'))`

func grantArgs(project string, holder access.Actor) pgx.NamedArgs {
	return pgx.NamedArgs{"project": project, "actor": holder.ID, "kind": string(holder.Kind)}
}

func scanGrant(row pgx.Row, project string, holder access.Actor, located bool) (*models.Grant, error) {
	r := models.GrantRecord{ProjectID: project, Holder: holder}
	var temporary bool
	var start, end *time.Time
	var span *string
	fields := []any{&r.ID, &r.Name, &r.Folder.ID, &r.Role, &r.Recursive, &temporary, &span, &start, &end, &r.CreatedAt, &r.UpdatedAt}
	if located {
		fields = append(fields, &r.Folder.Environment, &r.Folder.Path, &r.Folder.Reserved)
	}
	if err := row.Scan(fields...); err != nil {
		return nil, err
	}
	if temporary {
		w := models.Window{}
		if span != nil {
			w.Range = *span
		}
		if start != nil {
			w.Start = *start
		}
		if end != nil {
			w.End = *end
		}
		r.Window = &w
	}
	return models.RestoreGrant(r), nil
}

func (s *postgres) ListGrants(ctx context.Context, project string, holder access.Actor) ([]*models.Grant, error) {
	const query = `WITH RECURSIVE held AS (
 SELECT * FROM additional_privileges WHERE "projectId"=@project AND "folderId" IS NOT NULL AND role IS NOT NULL AND ` + holderFilter + `
 ), folders AS (
 SELECT DISTINCT f.id AS grant_folder,f.id,f."parentId",f."envId",ARRAY[f.name::text] AS segments,COALESCE(f."isReserved",false) AS reserved
 FROM secret_folders f JOIN held h ON h."folderId"=f.id
 UNION ALL
 SELECT p.grant_folder,f.id,f."parentId",f."envId",array_prepend(f.name::text,p.segments),p.reserved
 FROM secret_folders f JOIN folders p ON p."parentId"=f.id AND p."envId"=f."envId"
 ) SELECT ` + grantSelect + `,e.slug,'/'||COALESCE(array_to_string(f.segments[2:],'/'),''),f.reserved
 FROM held ap JOIN folders f ON f.grant_folder=ap."folderId" AND f."parentId" IS NULL
 JOIN project_environments e ON e.id=f."envId" AND e."projectId"=@project AND e."deleteAfter" IS NULL
 ORDER BY e.slug,'/'||COALESCE(array_to_string(f.segments[2:],'/'),'')`
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query, grantArgs(project, holder))
	if err != nil {
		return nil, errutil.DatabaseErr("List folder grants").WithErr(err)
	}
	defer rows.Close()
	out := make([]*models.Grant, 0)
	for rows.Next() {
		g, err := scanGrant(rows, project, holder, true)
		if err != nil {
			return nil, errutil.DatabaseErr("Read folder grant").WithErr(err)
		}
		out = append(out, g)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("List folder grants").WithErr(err)
	}
	return out, nil
}

func (s *postgres) LockGrant(ctx context.Context, project string, folder uuid.UUID, holder access.Actor) (*models.Grant, error) {
	args := grantArgs(project, holder)
	args["folder"] = folder
	row := s.conn.Writer().QueryRow(ctx, `SELECT `+grantColumns+` FROM additional_privileges
 WHERE "projectId"=@project AND "folderId"=@folder AND `+holderFilter+` FOR UPDATE`, args)
	g, err := scanGrant(row, project, holder, false)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Find additional privilege for update").WithErr(err)
	}
	return g, nil
}

const updateFields = `role=@role,"appliesToSubfolders"=@recursive,"isTemporary"=@temporary,
 "temporaryMode"=@mode,"temporaryRange"=@range,"temporaryAccessStartTime"=@start,"temporaryAccessEndTime"=@end`

func writeArgs(r models.GrantRecord) pgx.NamedArgs {
	args := grantArgs(r.ProjectID, r.Holder)
	args["id"], args["folder"], args["name"], args["role"], args["recursive"] = r.ID, r.Folder.ID, r.Name, string(r.Role), r.Recursive
	args["temporary"] = r.Window != nil
	args["mode"], args["range"], args["start"], args["end"] = nil, nil, nil, nil
	if r.Window != nil {
		args["mode"], args["range"], args["start"], args["end"] = "relative", r.Window.Range, r.Window.Start, r.Window.End
	}
	return args
}

func (s *postgres) Insert(ctx context.Context, g *models.Grant) (*models.Grant, error) {
	r := g.Record()
	row := s.conn.Writer().QueryRow(ctx, `INSERT INTO additional_privileges
 (name,"projectId","folderId",role,"actorUserId","actorIdentityId","appliesToSubfolders","isTemporary","temporaryMode","temporaryRange","temporaryAccessStartTime","temporaryAccessEndTime")
 VALUES (@name,@project,@folder,@role,CASE WHEN @kind='user' THEN @actor::uuid END,CASE WHEN @kind='identity' THEN @actor::uuid END,
 @recursive,@temporary,@mode,@range,@start,@end) RETURNING `+grantColumns, writeArgs(r))
	inserted, err := scanGrant(row, r.ProjectID, r.Holder, false)
	var pgerr *pgconn.PgError
	if errors.As(err, &pgerr) && pgerr.Code == "23505" {
		return nil, ErrDuplicate
	}
	return attachFolder(inserted, r.Folder, err)
}

func (s *postgres) Save(ctx context.Context, g *models.Grant) (*models.Grant, error) {
	r := g.Record()
	row := s.conn.Writer().QueryRow(ctx, `UPDATE additional_privileges SET `+updateFields+` WHERE id=@id RETURNING `+grantColumns, writeArgs(r))
	changed, err := scanGrant(row, r.ProjectID, r.Holder, false)
	return attachFolder(changed, r.Folder, err)
}

func attachFolder(g *models.Grant, f models.Folder, err error) (*models.Grant, error) {
	if err != nil {
		return nil, errutil.DatabaseErr("Write folder grant").WithErr(err)
	}
	r := g.Record()
	r.Folder = f
	return models.RestoreGrant(r), nil
}

func (s *postgres) Delete(ctx context.Context, g *models.Grant) error {
	// TODO(port): approvals — report the deleted grant through the lifecycle service in this transaction.
	_, err := s.conn.Writer().Exec(ctx, `WITH removed AS (DELETE FROM additional_privileges WHERE id=@id RETURNING "grantId")
 UPDATE approval_request_grants SET status='revoked',"revokedAt"=now()
 WHERE status='active' AND id IN (SELECT "grantId" FROM removed)`, pgx.NamedArgs{"id": g.Record().ID})
	if err != nil {
		return errutil.DatabaseErr("Delete folder grant").WithErr(err)
	}
	return nil
}

func (s *postgres) BumpFolderVersion(ctx context.Context, project string) error {
	expiry := time.Now().Add(48 * time.Hour)
	_, err := s.counters.IncrementBy(ctx, keystore.PrefixProjectFolderPermissionVersion(project), 1, &expiry, s.conn.Writer())
	return err
}
