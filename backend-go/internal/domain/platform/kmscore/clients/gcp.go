package clients

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"

	kms "cloud.google.com/go/kms/apiv1"
	"cloud.google.com/go/kms/apiv1/kmspb"
	"golang.org/x/oauth2"
	"golang.org/x/oauth2/google"
	"google.golang.org/api/iterator"
	"google.golang.org/api/option"
	"google.golang.org/grpc"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const gcpScope = "https://www.googleapis.com/auth/cloud-platform"

type gcpClient struct {
	kms      *kms.KeyManagementClient
	location string
	keyName  string
}

func newGcpClient(ctx context.Context, p *Providers, inputs models.GcpInputs) (*gcpClient, error) {
	credentialJSON, err := json.Marshal(inputs.Credential)
	if err != nil {
		return nil, fmt.Errorf("marshal GCP credential: %w", err)
	}
	// The credential names its own token URL, so tokens are fetched through the egress policy too.
	tokenCtx := context.WithValue(context.WithoutCancel(ctx), oauth2.HTTPClient, p.Egress.HTTPClient(requestTimeout))
	creds, err := google.CredentialsFromJSONWithType(tokenCtx, credentialJSON, google.ServiceAccount, gcpScope)
	if err != nil {
		return nil, err
	}
	client, err := kms.NewKeyManagementClient(ctx,
		option.WithTokenSource(creds.TokenSource),
		option.WithGRPCDialOption(grpc.WithContextDialer(func(ctx context.Context, address string) (net.Conn, error) {
			return p.Egress.DialContext(ctx, "tcp", address)
		})),
	)
	if err != nil {
		return nil, err
	}
	return &gcpClient{
		kms:      client,
		location: fmt.Sprintf("projects/%s/locations/%s", inputs.Credential.ProjectID, inputs.GcpRegion),
		keyName:  inputs.KeyName,
	}, nil
}

func (c *gcpClient) ValidateConnection(ctx context.Context) error {
	if _, err := c.keyRings(ctx); err != nil {
		return errutil.BadRequest("Cannot connect to GCP KMS").WithErrf("list key rings: %w", err)
	}
	return nil
}

func (c *gcpClient) keyRings(ctx context.Context) ([]string, error) {
	var names []string
	it := c.kms.ListKeyRings(ctx, &kmspb.ListKeyRingsRequest{Parent: c.location})
	for {
		ring, err := it.Next()
		if errors.Is(err, iterator.Done) {
			return names, nil
		}
		if err != nil {
			return nil, err
		}
		names = append(names, ring.GetName())
	}
}

func (c *gcpClient) ListKeys(ctx context.Context) ([]string, error) {
	keys, err := c.listKeys(ctx)
	if err != nil {
		slog.ErrorContext(ctx, "Could not validate GCP KMS connection and credentials", "error", err) //nolint:sloglint // a provider client has no request logger; the failure must not be lost
		return nil, errutil.BadRequest("Could not validate GCP KMS connection and credentials").WithErrf("list GCP keys: %w", err)
	}
	return keys, nil
}

func (c *gcpClient) listKeys(ctx context.Context) ([]string, error) {
	rings, err := c.keyRings(ctx)
	if err != nil {
		return nil, err
	}
	keys := []string{}
	for _, ring := range rings {
		it := c.kms.ListCryptoKeys(ctx, &kmspb.ListCryptoKeysRequest{Parent: ring})
		for {
			key, err := it.Next()
			if errors.Is(err, iterator.Done) {
				break
			}
			if err != nil {
				return nil, err
			}
			keys = append(keys, key.GetName())
		}
	}
	return keys, nil
}

func (c *gcpClient) Encrypt(ctx context.Context, plainText []byte) ([]byte, error) {
	out, err := c.kms.Encrypt(ctx, &kmspb.EncryptRequest{Name: c.keyName, Plaintext: plainText})
	if err != nil {
		return nil, err
	}
	if len(out.GetCiphertext()) == 0 {
		return nil, errors.New("encryption failed")
	}
	return out.GetCiphertext(), nil
}

func (c *gcpClient) Decrypt(ctx context.Context, cipherText []byte) ([]byte, error) {
	out, err := c.kms.Decrypt(ctx, &kmspb.DecryptRequest{Name: c.keyName, Ciphertext: cipherText})
	if err != nil {
		return nil, err
	}
	if len(out.GetPlaintext()) == 0 {
		return nil, errors.New("decryption failed")
	}
	return out.GetPlaintext(), nil
}

func (c *gcpClient) Close() error {
	if err := c.kms.Close(); err != nil {
		return fmt.Errorf("failed to cleanup GCP KMS client: %w", err)
	}
	return nil
}
