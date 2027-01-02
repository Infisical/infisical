// Package gcpserviceaccountkey rotates the keys of a Google Cloud service account. A key exists in
// GCP before the rotation records it, so every failure after a key is created deletes that key, or it
// would be left untracked and count toward GCP's limit of 10 keys per service account.
package gcpserviceaccountkey

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// Credential is a service account key, stored in the rotation's generated credentials.
type Credential struct {
	KeyID             string `json:"keyId"`
	ServiceAccountKey string `json:"serviceAccountKey"`
}

// APIError is an error response from a Google API, or a request that got no response (Status 0).
type APIError struct {
	Status int
	// GoogleStatus is the error.status field, such as FAILED_PRECONDITION.
	GoogleStatus string
	// Reason is the google.rpc.ErrorInfo reason, such as SERVICE_DISABLED.
	Reason  string
	Message string
}

func (e *APIError) Error() string { return e.Message }

// CreatedKey is the IAM response to a key creation.
type CreatedKey struct {
	Name           string
	PrivateKeyData string
}

// IAM manages the service account's keys, signed in as the app connection.
type IAM interface {
	CreateKey(ctx context.Context, serviceAccountEmail string) (CreatedKey, error)
	DeleteKey(ctx context.Context, serviceAccountEmail, keyID string) error
	// Authenticate exchanges a signed JWT made with the key file for an access token.
	Authenticate(ctx context.Context, keyFile []byte) error
}

type parameters struct {
	ServiceAccountEmail string `json:"serviceAccountEmail"`
}

type Provider struct {
	iam         IAM
	email       string
	activeIndex int
}

func New(iam IAM, rawParameters json.RawMessage, activeIndex int) (*Provider, error) {
	var params parameters
	if err := json.Unmarshal(rawParameters, &params); err != nil {
		return nil, errutil.InternalServer("Failed to read secret rotation parameters").WithErr(err)
	}
	return &Provider{iam: iam, email: params.ServiceAccountEmail, activeIndex: activeIndex}, nil
}

func (p *Provider) Issue(ctx context.Context, _ json.RawMessage) (json.RawMessage, error) {
	c, err := p.createKey(ctx)
	if err != nil {
		return nil, err
	}
	return p.marshal(ctx, c)
}

// Rotate creates the new key before deleting the inactive one, so a failed create cannot leave the
// service account with fewer working keys; a failed delete removes the new key again.
func (p *Provider) Rotate(ctx context.Context, _, inactive json.RawMessage) (json.RawMessage, error) {
	var old Credential
	if inactive != nil {
		if err := json.Unmarshal(inactive, &old); err != nil {
			return nil, errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
		}
	}
	next, err := p.createKey(ctx)
	if err != nil {
		return nil, err
	}
	if old.KeyID != "" {
		if err := p.deleteKey(ctx, old.KeyID); err != nil {
			return nil, p.cleanup(ctx, next.KeyID, err)
		}
	}
	return p.marshal(ctx, next)
}

// Revoke deletes the active key last, so a failure part way through leaves the rotation with a key
// that still works.
func (p *Provider) Revoke(ctx context.Context, generated []json.RawMessage) error {
	order := make([]json.RawMessage, 0, len(generated))
	for i, raw := range generated {
		if i != p.activeIndex {
			order = append(order, raw)
		}
	}
	if p.activeIndex >= 0 && p.activeIndex < len(generated) {
		order = append(order, generated[p.activeIndex])
	}
	for _, raw := range order {
		var c Credential
		if err := json.Unmarshal(raw, &c); err != nil {
			return errutil.InternalServer("Failed to read secret rotation credentials").WithErr(err)
		}
		if err := p.deleteKey(ctx, c.KeyID); err != nil {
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
	var message string
	if !json.Valid([]byte(c.ServiceAccountKey)) {
		// The parse error could quote part of the input, which is the private key.
		message = "The service account key is not valid JSON."
	} else if err := p.iam.Authenticate(ctx, []byte(c.ServiceAccountKey)); err != nil {
		message = errMessage(err)
	} else {
		return nil
	}
	return errutil.BadRequest("GCP rejected key %q of service account %q: %s", c.KeyID, p.email, message)
}

func (p *Provider) createKey(ctx context.Context) (Credential, error) {
	created, err := p.iam.CreateKey(ctx, p.email)
	if err != nil {
		return Credential{}, p.keyManagementErr(err, fmt.Sprintf("create a key for GCP service account %q", p.email))
	}
	keyID := created.Name[strings.LastIndex(created.Name, "/")+1:]
	if keyID == "" {
		return Credential{}, errutil.BadRequest("GCP did not return an ID for the new key of service account %q.", p.email)
	}
	if created.PrivateKeyData == "" {
		return Credential{}, p.cleanup(ctx, keyID, errutil.BadRequest("GCP did not return the private key for the new key %q of service account %q.", keyID, p.email))
	}
	key, err := base64.StdEncoding.DecodeString(created.PrivateKeyData)
	if err != nil {
		return Credential{}, p.cleanup(ctx, keyID, errutil.BadRequest("GCP did not return the private key for the new key %q of service account %q.", keyID, p.email))
	}
	return Credential{KeyID: keyID, ServiceAccountKey: string(key)}, nil
}

func (p *Provider) marshal(ctx context.Context, c Credential) (json.RawMessage, error) {
	raw, err := json.Marshal(c)
	if err != nil {
		return nil, p.cleanup(ctx, c.KeyID, errutil.InternalServer("Failed to write secret rotation credentials").WithErr(err))
	}
	return raw, nil
}

// deleteKey treats a key that is already gone (deleted in the console or by an earlier attempt) as deleted.
func (p *Provider) deleteKey(ctx context.Context, keyID string) error {
	err := p.iam.DeleteKey(ctx, p.email, keyID)
	var apiErr *APIError
	if err == nil || (errors.As(err, &apiErr) && apiErr.Status == http.StatusNotFound) {
		return nil
	}
	return p.keyManagementErr(err, fmt.Sprintf("delete key %q of GCP service account %q", keyID, p.email))
}

// cleanup deletes a key created by a step that then failed with cause.
func (p *Provider) cleanup(ctx context.Context, keyID string, cause error) error {
	if err := p.deleteKey(ctx, keyID); err != nil {
		return errutil.BadRequest("%s The new key %q could not be deleted and may need to be removed manually from GCP service account %q: %s",
			errMessage(cause), keyID, p.email, errMessage(err))
	}
	return cause
}

func (p *Provider) keyManagementErr(err error, action string) error {
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		var domain *errutil.Error
		if errors.As(err, &domain) {
			return err
		}
		return errutil.BadRequest("Failed to %s: %s", action, err.Error())
	}
	switch {
	case apiErr.Reason == "SERVICE_DISABLED":
		return errutil.BadRequest("Failed to %s: the Identity and Access Management (IAM) API is not enabled on the GCP project of the connection's service account. Enable it in the Google Cloud console and try again.", action)
	case apiErr.Status == http.StatusForbidden:
		return errutil.BadRequest("Failed to %s: the connection's service account is not allowed to manage keys of GCP service account %q. Grant it the Service Account Key Admin role (roles/iam.serviceAccountKeyAdmin) on that service account and try again.", action, p.email)
	case apiErr.Status == http.StatusNotFound:
		return errutil.BadRequest("Failed to %s: GCP service account %q was not found.", action, p.email)
	case apiErr.GoogleStatus == "FAILED_PRECONDITION":
		return errutil.BadRequest("Failed to %s: %s This usually means GCP service account %q already has the maximum of 10 keys, or an organization policy (iam.disableServiceAccountKeyCreation) blocks key creation.", action, apiErr.Message, p.email)
	}
	return errutil.BadRequest("Failed to %s: %s", action, apiErr.Message)
}

func errMessage(err error) string {
	var domain *errutil.Error
	if errors.As(err, &domain) {
		return domain.Message
	}
	return err.Error()
}
