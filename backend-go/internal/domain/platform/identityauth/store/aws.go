package store

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// AWSStore is the identity_aws_auths table. Lookups return (nil, nil) when the identity has no
// AWS Auth; Update returns a 409 when the config changed since it was read and a 404 when it was
// deleted.
type AWSStore interface {
	FindByIdentityID(ctx context.Context, identityID string, from pgtx.ReadFrom) (*models.AWSAuth, error)
	Insert(ctx context.Context, auth *models.AWSAuth) (*models.AWSAuth, error)
	Update(ctx context.Context, auth *models.AWSAuth) (*models.AWSAuth, error)
	DeleteByIdentityID(ctx context.Context, identityID string) (*models.AWSAuth, error)
}

type awsRow struct {
	baseRow
	Type                 string `db:"type"`
	STSEndpoint          string `db:"stsEndpoint"`
	AllowedPrincipalARNs string `db:"allowedPrincipalArns"`
	AllowedAccountIDs    string `db:"allowedAccountIds"`
}

type awsStore struct {
	t table[awsRow, models.AWSAuth]
}

func NewAWS(conn pgtx.Conn) AWSStore {
	return &awsStore{t: table[awsRow, models.AWSAuth]{
		conn: conn, name: "identity_aws_auths", label: "IdentityAwsAuth",
		columns: baseColumns + `, type, "stsEndpoint", "allowedPrincipalArns", "allowedAccountIds"`,
		model: func(r *awsRow) (*models.AWSAuth, error) {
			base, err := r.record()
			if err != nil {
				return nil, err
			}
			return models.RestoreAWSAuth(models.AWSAuthRecord{
				AuthMethodRecord: base, Type: r.Type, STSEndpoint: r.STSEndpoint,
				AllowedPrincipalARNs: r.AllowedPrincipalARNs, AllowedAccountIDs: r.AllowedAccountIDs,
			}), nil
		},
	}}
}

func awsArgs(auth *models.AWSAuth) (pgx.NamedArgs, error) {
	rec := auth.Record()
	args, err := baseArgs(rec.AuthMethodRecord)
	if err != nil {
		return nil, err
	}
	return merge(args, pgx.NamedArgs{
		"type": rec.Type, "stsEndpoint": rec.STSEndpoint,
		"allowedPrincipalArns": rec.AllowedPrincipalARNs, "allowedAccountIds": rec.AllowedAccountIDs,
	}), nil
}

func (s *awsStore) FindByIdentityID(ctx context.Context, identityID string, from pgtx.ReadFrom) (*models.AWSAuth, error) {
	return s.t.findByIdentityID(ctx, identityID, from)
}

func (s *awsStore) Insert(ctx context.Context, auth *models.AWSAuth) (*models.AWSAuth, error) {
	args, err := awsArgs(auth)
	if err != nil {
		return nil, s.t.dbErr("Insert", err)
	}
	return s.t.insert(ctx,
		policyInsertColumns+`, type, "stsEndpoint", "allowedPrincipalArns", "allowedAccountIds"`,
		policyInsertValues+`, @type, @stsEndpoint, @allowedPrincipalArns, @allowedAccountIds`, args)
}

func (s *awsStore) Update(ctx context.Context, auth *models.AWSAuth) (*models.AWSAuth, error) {
	args, err := awsArgs(auth)
	if err != nil {
		return nil, s.t.dbErr("Update", err)
	}
	return s.t.update(ctx,
		policySet+`, type = @type, "stsEndpoint" = @stsEndpoint, "allowedPrincipalArns" = @allowedPrincipalArns, "allowedAccountIds" = @allowedAccountIds`, args)
}

func (s *awsStore) DeleteByIdentityID(ctx context.Context, identityID string) (*models.AWSAuth, error) {
	return s.t.deleteByIdentityID(ctx, identityID)
}
