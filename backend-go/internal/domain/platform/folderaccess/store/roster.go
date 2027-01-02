package store

import (
	"context"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Roster interface {
	Page(context.Context, uuid.UUID, string, access.ActorKind, int, int, string) ([]models.Member, int, error)
}

type rosterPostgres struct{ conn pgtx.Conn }

func NewRoster(conn pgtx.Conn) Roster { return &rosterPostgres{conn} }

func (s *rosterPostgres) Page(ctx context.Context, org uuid.UUID, project string, kind access.ActorKind, limit, offset int, search string) ([]models.Member, int, error) {
	// TODO(port): access-control — use the project roster and group member readers.
	const base = `WITH scoped AS (SELECT id,"actorGroupId",%s AS actor FROM memberships
  WHERE scope='project' AND "scopeOrgId"=@org AND "scopeProjectId"=@project),
  holders AS (SELECT actor,id FROM scoped WHERE actor IS NOT NULL UNION ALL
   SELECT gm.%s,NULL::uuid FROM scoped JOIN %s gm ON gm."groupId"=scoped."actorGroupId"),
  members AS (
   SELECT a.id,%s AS name,%s AS email,%s AS first_name,%s AS last_name,(array_agg(h.id) FILTER (WHERE h.id IS NOT NULL))[1] AS membership
   FROM holders h JOIN %s a ON a.id=h.actor WHERE %s AND (%s)
   GROUP BY a.id
  ) `
	var prefix string
	if kind == access.ActorUser {
		prefix = fmt.Sprintf(base, `"actorUserId"`, `"userId"`, "user_group_membership", "a.username", "a.email", `a."firstName"`, `a."lastName"`, "users", `NOT a."isGhost"`,
			`@search='' OR a.username ILIKE @pattern OR a.email ILIKE @pattern OR a."firstName" ILIKE @pattern OR a."lastName" ILIKE @pattern`)
	} else {
		prefix = fmt.Sprintf(base, `"actorIdentityId"`, `"identityId"`, "identity_group_membership", "a.name", "NULL::text", "NULL::text", "NULL::text", "identities", "TRUE", `@search='' OR a.name ILIKE @pattern`)
	}
	escaped := strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`).Replace(search)
	q := s.conn.Reader(pgtx.Replica)
	args := pgx.NamedArgs{"org": org, "project": project, "search": search, "pattern": "%" + escaped + "%"}
	var total int
	if err := q.QueryRow(ctx, prefix+`SELECT count(*) FROM members`, args).Scan(&total); err != nil {
		return nil, 0, errutil.DatabaseErr("Count folder access members").WithErr(err)
	}
	args["limit"], args["offset"] = limit, offset
	rows, err := q.Query(ctx, prefix+`SELECT id,name,email,first_name,last_name,membership FROM members ORDER BY lower(name) COLLATE "en-x-icu",id LIMIT @limit OFFSET @offset`, args)
	if err != nil {
		return nil, 0, errutil.DatabaseErr("List folder access members").WithErr(err)
	}
	defer rows.Close()
	out := make([]models.Member, 0)
	for rows.Next() {
		var m models.Member
		if err := rows.Scan(&m.ID, &m.Name, &m.Email, &m.FirstName, &m.LastName, &m.MembershipID); err != nil {
			return nil, 0, errutil.DatabaseErr("Read folder access member").WithErr(err)
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, errutil.DatabaseErr("List folder access members").WithErr(err)
	}
	return out, total, nil
}
