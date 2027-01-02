package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ActorAttribute is one key/value an org attached to a user or identity (identity_metadata).
type ActorAttribute struct {
	ID      uuid.UUID
	ActorID uuid.UUID
	Key     string
	Value   string
}

// NewActorAttribute is a key/value to store; the store assigns the id.
type NewActorAttribute struct {
	Key   string
	Value string
}

// IdentityAttributes stores the attributes orgs attach to users and identities. Only a user or an identity
// owns attributes; a group actor is refused.
type IdentityAttributes interface {
	// Replace deletes the actor's attributes in the org and inserts these.
	Replace(ctx context.Context, orgID uuid.UUID, actor models.Actor, attributes []NewActorAttribute) ([]ActorAttribute, error)
	DeleteForActor(ctx context.Context, orgID uuid.UUID, actor models.Actor) error
	// ListForActors lists across every org when orgID is nil.
	ListForActors(ctx context.Context, kind models.ActorKind, actorIDs []uuid.UUID, orgID *uuid.UUID, from pgtx.ReadFrom) ([]ActorAttribute, error)
}

type identityAttributesPostgres struct {
	conn pgtx.Conn
}

func NewIdentityAttributesPostgres(conn pgtx.Conn) IdentityAttributes {
	return &identityAttributesPostgres{conn: conn}
}

func attributeOwnerColumn(kind models.ActorKind) (string, error) {
	switch kind {
	case models.ActorUser:
		return `"userId"`, nil
	case models.ActorIdentity:
		return `"identityId"`, nil
	default:
		return "", errutil.BadRequest("Only a user or an identity has attributes")
	}
}

func (s *identityAttributesPostgres) Replace(ctx context.Context, orgID uuid.UUID, actor models.Actor, attributes []NewActorAttribute) ([]ActorAttribute, error) {
	column, err := attributeOwnerColumn(actor.Kind)
	if err != nil {
		return nil, err
	}
	if err := s.DeleteForActor(ctx, orgID, actor); err != nil {
		return nil, err
	}
	if len(attributes) == 0 {
		return []ActorAttribute{}, nil
	}
	keys := make([]string, len(attributes))
	values := make([]string, len(attributes))
	for i, attribute := range attributes {
		keys[i], values[i] = attribute.Key, attribute.Value
	}
	rows, err := s.conn.Writer().Query(ctx,
		`INSERT INTO identity_metadata ("orgId", `+column+`, key, value)
		 SELECT @orgId, @actorId, k, v FROM unnest(@keys::text[], @values::text[]) AS t(k, v)
		 RETURNING id, key, value`,
		pgx.NamedArgs{"orgId": orgID, "actorId": actor.ID, "keys": keys, "values": values})
	if err != nil {
		return nil, errutil.DatabaseErr("Replace actor attributes").WithErr(err)
	}
	defer rows.Close()
	inserted := make([]ActorAttribute, 0, len(attributes))
	for rows.Next() {
		attribute := ActorAttribute{ActorID: actor.ID}
		if err := rows.Scan(&attribute.ID, &attribute.Key, &attribute.Value); err != nil {
			return nil, errutil.DatabaseErr("Replace actor attributes").WithErr(err)
		}
		inserted = append(inserted, attribute)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("Replace actor attributes").WithErr(err)
	}
	return inserted, nil
}

func (s *identityAttributesPostgres) DeleteForActor(ctx context.Context, orgID uuid.UUID, actor models.Actor) error {
	column, err := attributeOwnerColumn(actor.Kind)
	if err != nil {
		return err
	}
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM identity_metadata WHERE "orgId" = @orgId AND `+column+` = @actorId`,
		pgx.NamedArgs{"orgId": orgID, "actorId": actor.ID}); err != nil {
		return errutil.DatabaseErr("Delete actor attributes").WithErr(err)
	}
	return nil
}

func (s *identityAttributesPostgres) ListForActors(ctx context.Context, kind models.ActorKind, actorIDs []uuid.UUID, orgID *uuid.UUID, from pgtx.ReadFrom) ([]ActorAttribute, error) {
	if len(actorIDs) == 0 {
		return nil, nil
	}
	column, err := attributeOwnerColumn(kind)
	if err != nil {
		return nil, err
	}
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT id, `+column+`, key, value FROM identity_metadata
		 WHERE `+column+` = ANY(@actorIds) AND (@orgId::uuid IS NULL OR "orgId" = @orgId)`,
		pgx.NamedArgs{"actorIds": actorIDs, "orgId": orgID})
	if err != nil {
		return nil, errutil.DatabaseErr("List actor attributes").WithErr(err)
	}
	defer rows.Close()
	var attributes []ActorAttribute
	for rows.Next() {
		var attribute ActorAttribute
		if err := rows.Scan(&attribute.ID, &attribute.ActorID, &attribute.Key, &attribute.Value); err != nil {
			return nil, errutil.DatabaseErr("List actor attributes").WithErr(err)
		}
		attributes = append(attributes, attribute)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("List actor attributes").WithErr(err)
	}
	return attributes, nil
}
