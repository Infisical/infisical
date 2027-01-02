// Package awsiamusersecret rotates the access keys of an AWS IAM user. AWS allows two keys per user,
// so a rotation deletes the oldest key when the user already has two before creating a new one.
package awsiamusersecret

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

// Credential is an access key, stored in the rotation's generated credentials.
type Credential struct {
	AccessKeyID     string `json:"accessKeyId"`
	SecretAccessKey string `json:"secretAccessKey"`
}

// AccessKey is a key listed on the user, without its secret.
type AccessKey struct {
	ID        string
	CreatedAt time.Time
}

// IAM manages the user's access keys, signed in as the app connection.
type IAM interface {
	ListAccessKeys(ctx context.Context, userName string) ([]AccessKey, error)
	CreateAccessKey(ctx context.Context, userName string) (Credential, error)
	DeleteAccessKey(ctx context.Context, userName, accessKeyID string) error
	// CheckKey signs a request with the key itself.
	CheckKey(ctx context.Context, c Credential) error
}

type parameters struct {
	UserName string `json:"userName"`
}

type Provider struct {
	iam    IAM
	params parameters
}

func New(iam IAM, rawParameters json.RawMessage) (*Provider, error) {
	var params parameters
	if err := json.Unmarshal(rawParameters, &params); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation parameters").WithErr(err)
	}
	return &Provider{iam: iam, params: params}, nil
}

func (p *Provider) Issue(ctx context.Context, _ json.RawMessage) (json.RawMessage, error) {
	return p.createKey(ctx)
}

func (p *Provider) Rotate(ctx context.Context, _, _ json.RawMessage) (json.RawMessage, error) {
	return p.createKey(ctx)
}

// Revoke deletes every generated key.
func (p *Provider) Revoke(ctx context.Context, generated []json.RawMessage) error {
	for _, raw := range generated {
		var c Credential
		if err := json.Unmarshal(raw, &c); err != nil {
			return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
		}
		if err := p.iam.DeleteAccessKey(ctx, p.params.UserName, c.AccessKeyID); err != nil {
			return err
		}
	}
	return nil
}

func (p *Provider) Check(ctx context.Context, active json.RawMessage) error {
	var c Credential
	if err := json.Unmarshal(active, &c); err != nil {
		return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
	}
	return p.iam.CheckKey(ctx, Credential{AccessKeyID: strings.TrimSpace(c.AccessKeyID), SecretAccessKey: strings.TrimSpace(c.SecretAccessKey)})
}

func (p *Provider) createKey(ctx context.Context) (json.RawMessage, error) {
	keys, err := p.iam.ListAccessKeys(ctx, p.params.UserName)
	if err != nil {
		return nil, err
	}
	if len(keys) >= 2 {
		sort.SliceStable(keys, func(i, j int) bool { return keys[i].CreatedAt.Before(keys[j].CreatedAt) })
		oldest := keys[0].ID
		if oldest == "" {
			oldest = keys[1].ID
		}
		if oldest != "" {
			if err := p.iam.DeleteAccessKey(ctx, p.params.UserName, oldest); err != nil {
				return nil, err
			}
		}
	}
	c, err := p.iam.CreateAccessKey(ctx, p.params.UserName)
	if err != nil {
		return nil, err
	}
	return json.Marshal(c)
}
