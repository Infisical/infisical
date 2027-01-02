package clients

import (
	"context"
	"net/http"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// azureClient is not ported yet: every call answers 501 so an Azure Key Vault
// KMS can neither be saved nor used, rather than appearing to work.
type azureClient struct{}

func newAzureClient(*Providers, models.AzureInputs, *uuid.UUID) *azureClient { return &azureClient{} }

func errAzureNotImplemented() error {
	return errutil.InternalServer("Azure Key Vault external KMS is not implemented in the Go backend yet").WithStatus(http.StatusNotImplemented).WithName("NotImplemented")
}

func (c *azureClient) ValidateConnection(context.Context) error { return errAzureNotImplemented() }
func (c *azureClient) ValidateUnwrap(context.Context, [][]byte) error {
	return errAzureNotImplemented()
}
func (c *azureClient) Encrypt(context.Context, []byte) ([]byte, error) {
	return nil, errAzureNotImplemented()
}
func (c *azureClient) Decrypt(context.Context, []byte) ([]byte, error) {
	return nil, errAzureNotImplemented()
}
func (c *azureClient) Close() error { return nil }
