package kmipservertest

import (
	"context"
	"errors"
	"time"

	"github.com/infisical/api/internal/domain/kms/kmipserver/service"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	ramodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	raservice "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// FakePermission denies the listed actions and records the order of the checks.
type FakePermission struct {
	Denied  map[service.Action]bool
	Checked []service.Action
}

func (p *FakePermission) AssertKmipServer(_ context.Context, _ *auth.Identity, action service.Action) error {
	p.Checked = append(p.Checked, action)
	if p.Denied[action] {
		return errutil.Forbidden("denied %s", action)
	}
	return nil
}

// FakeResourceAuth keeps auth methods and enrollment tokens in memory. It is not transactional.
type FakeResourceAuth struct {
	Methods map[string]raservice.SetMethodInput
	// Tokens maps an enrollment token to the resource id it enrolls.
	Tokens   map[string]string
	Consumed []string
	// AwsRefusal, when set, is what VerifyAws answers.
	AwsRefusal error
	BindErr    error
}

func NewFakeResourceAuth() *FakeResourceAuth {
	return &FakeResourceAuth{Methods: map[string]raservice.SetMethodInput{}, Tokens: map[string]string{}}
}

func view(in raservice.SetMethodInput, id string) *raservice.AuthMethodView {
	v := &raservice.AuthMethodView{Method: in.Method}
	if in.Aws != nil {
		v.Aws = &raservice.AwsView{ID: "aws-" + id, AllowedPrincipalArns: in.Aws.AllowedPrincipalArns, AllowedAccountIDs: in.Aws.AllowedAccountIDs}
	}
	return v
}

func (f *FakeResourceAuth) Bind(_ context.Context, _ *pgtx.Tx, resource ramodels.ResourceRef, authMethod *raservice.BindInput) error {
	if f.BindErr != nil {
		return f.BindErr
	}
	f.Methods[resource.ID] = authMethod.SetMethodInput
	return nil
}

func (f *FakeResourceAuth) ConsumeEnrollmentToken(_ context.Context, _ *pgtx.Tx, enrollmentTokenID string) error {
	f.Consumed = append(f.Consumed, enrollmentTokenID)
	delete(f.Tokens, enrollmentTokenID)
	return nil
}

func (f *FakeResourceAuth) DropPendingTokens(_ context.Context, _ *pgtx.Tx, resource ramodels.ResourceRef) error {
	for token, id := range f.Tokens {
		if id == resource.ID {
			delete(f.Tokens, token)
		}
	}
	return nil
}

func (f *FakeResourceAuth) GetView(_ context.Context, resource ramodels.ResourceRef, _, _ string, _ pgtx.ReadFrom) (*raservice.AuthMethodView, error) {
	method, ok := f.Methods[resource.ID]
	if !ok {
		return nil, nil //nolint:nilnil // nothing configured
	}
	return view(method, resource.ID), nil
}

func (f *FakeResourceAuth) FindMethod(_ context.Context, resource ramodels.ResourceRef) (ramodels.MethodType, error) {
	return f.Methods[resource.ID].Method, nil
}

func (f *FakeResourceAuth) SetMethod(_ context.Context, in *raservice.SetMethodParams) (*raservice.AuthMethodView, error) {
	f.Methods[in.Resource.ID] = in.AuthMethod
	return view(in.AuthMethod, in.Resource.ID), nil
}

func (f *FakeResourceAuth) CanRevoke(_ context.Context, _ ramodels.ResourceRef, tokenVersion int, _ string) (bool, error) {
	return tokenVersion > 0, nil
}

func (f *FakeResourceAuth) MintEnrollmentToken(_ context.Context, resource ramodels.ResourceRef, _ string) (*raservice.MintedEnrollmentToken, error) {
	token := "enroll-" + resource.ID
	f.Tokens[token] = resource.ID
	return &raservice.MintedEnrollmentToken{ID: token, Token: token, ExpiresAt: time.Now().Add(time.Hour)}, nil
}

func (f *FakeResourceAuth) IssueAccessToken(resource ramodels.ResourceRef, _ string, _ int) (string, error) {
	return "access-" + resource.ID, nil
}

func (f *FakeResourceAuth) VerifyAws(_ context.Context, _ raservice.LoginTarget, _ awssts.SignedRequest) (*raservice.AwsLogin, error) {
	if f.AwsRefusal != nil {
		return nil, f.AwsRefusal
	}
	return &raservice.AwsLogin{ConfigID: "aws-config", PrincipalArn: "arn:aws:iam::123456789012:role/kmip", AccountID: "123456789012"}, nil
}

func (f *FakeResourceAuth) VerifyEnrollmentToken(_ context.Context, token string, expected ramodels.ResourceType) (*raservice.VerifiedEnrollmentToken, error) {
	id, ok := f.Tokens[token]
	if !ok {
		return nil, errutil.Unauthorized("Invalid kmip server credentials")
	}
	return &raservice.VerifiedEnrollmentToken{Resource: ramodels.ResourceRef{Type: expected, ID: id}, EnrollmentTokenID: token}, nil
}

var ErrBind = errors.New("bind failed")
