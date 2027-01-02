package service

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type OCICompartment struct {
	ID   string
	Name string
}

type OCIResource struct {
	ID          string
	DisplayName string
}

type ociCredentials struct {
	UserOcid    string
	TenancyOcid string
	Region      string
	Fingerprint string
	PrivateKey  string
}

type ociClient struct {
	lookups     *Lookups
	privateKey  *rsa.PrivateKey
	keyID       string
	tenancy     string
	identityURL string
	vaultURL    string
}

var ociRegionLabel = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

func newOCIClient(lookups *Lookups, credentials *ociCredentials) (*ociClient, error) {
	region := strings.ToLower(strings.TrimSpace(credentials.Region))
	if !ociRegionLabel.MatchString(region) {
		return nil, errors.New("invalid OCI region")
	}
	key, err := parseOCIPrivateKey(credentials.PrivateKey)
	if err != nil {
		return nil, err
	}
	domain := ociRegionDomain(region)
	return &ociClient{
		lookups: lookups, privateKey: key,
		keyID:       credentials.TenancyOcid + "/" + credentials.UserOcid + "/" + credentials.Fingerprint,
		tenancy:     credentials.TenancyOcid,
		identityURL: "https://identity." + region + ".oci." + domain + "/20160918",
		vaultURL:    "https://kms." + region + "." + domain + "/20180608/vaults",
	}, nil
}

func ociRegionDomain(region string) string {
	switch region {
	case "us-langley-1", "us-luke-1", "us-gov-ashburn-1", "us-gov-chicago-1", "us-gov-phoenix-1":
		return "oraclegovcloud.com"
	case "uk-gov-london-1", "uk-gov-cardiff-1":
		return "oraclegovcloud.uk"
	case "ap-chiyoda-1", "ap-ibaraki-1":
		return "oraclecloud8.com"
	case "me-dcc-muscat-1", "me-ibri-1":
		return "oraclecloud9.com"
	case "ap-dcc-canberra-1":
		return "oraclecloud10.com"
	case "eu-dcc-milan-1", "eu-dcc-milan-2", "eu-dcc-dublin-1", "eu-dcc-dublin-2", "eu-dcc-rating-1", "eu-dcc-rating-2":
		return "oraclecloud14.com"
	case "ap-dcc-gazipur-1":
		return "oraclecloud15.com"
	case "eu-madrid-2", "eu-frankfurt-2":
		return "oraclecloud.eu"
	case "eu-jovanovac-1":
		return "oraclecloud20.com"
	case "me-dcc-doha-1", "me-alrayyan-1":
		return "oraclecloud21.com"
	case "us-somerset-1", "us-thames-1":
		return "oraclecloud23.com"
	case "eu-dcc-zurich-1", "eu-crissier-1":
		return "oraclecloud24.com"
	case "me-abudhabi-3", "me-alain-1":
		return "oraclecloud26.com"
	case "me-abudhabi-2", "me-abudhabi-4":
		return "oraclecloud29.com"
	case "ap-seoul-2", "ap-suwon-1", "ap-chuncheon-2":
		return "oraclecloud35.com"
	case "us-ashburn-2", "us-newark-1":
		return "oraclecloud42.com"
	case "eu-budapest-1":
		return "oraclecloud51.com"
	case "sa-riodejaneiro-1":
		return "oraclecloud52.com"
	default:
		return "oraclecloud.com"
	}
}

func parseOCIPrivateKey(value string) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode([]byte(value))
	if block == nil {
		return nil, errors.New("OCI private key is not PEM")
	}
	switch block.Type {
	case "RSA PRIVATE KEY":
		return x509.ParsePKCS1PrivateKey(block.Bytes)
	case "PRIVATE KEY":
		key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			return nil, err
		}
		if privateKey, ok := key.(*rsa.PrivateKey); ok {
			return privateKey, nil
		}
	}
	return nil, errors.New("OCI private key must be an RSA private key")
}

func (c *ociClient) get(ctx context.Context, endpoint string, query url.Values, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, withQuery(endpoint, query), http.NoBody)
	if err != nil {
		return err
	}
	if req.URL.Scheme != "https" || req.URL.Hostname() == "" || req.URL.User != nil || req.URL.Fragment != "" {
		return errors.New("invalid OCI endpoint")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Date", time.Now().UTC().Format(http.TimeFormat))
	signed := fmt.Sprintf("x-date: %s\n(request-target): get %s\nhost: %s", req.Header.Get("X-Date"), req.URL.RequestURI(), req.Host)
	digest := sha256.Sum256([]byte(signed))
	signature, err := rsa.SignPKCS1v15(nil, c.privateKey, crypto.SHA256, digest[:])
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", fmt.Sprintf(`Signature version="1",keyId=%q,algorithm="rsa-sha256",headers="x-date (request-target) host",signature=%q`,
		c.keyID, base64.StdEncoding.EncodeToString(signature)))
	return c.lookups.send(req, out)
}

func (l *Lookups) ociCredentials(ctx context.Context, actor *auth.Identity, id uuid.UUID) (ociCredentials, error) {
	var credentials ociCredentials
	onPlan, err := l.deps.Plan.HasEnterpriseAppConnections(ctx, actor.OrgID)
	if err != nil {
		return credentials, err
	}
	if !onPlan {
		return credentials, errutil.BadRequest("Failed to use app connection due to plan restriction. Upgrade plan to access enterprise app connections.")
	}
	_, err = l.connect(ctx, actor, models.AppOCI, id, &credentials)
	return credentials, err
}

func (l *Lookups) ListOCICompartments(ctx context.Context, actor *auth.Identity, id uuid.UUID) ([]OCICompartment, error) {
	credentials, err := l.ociCredentials(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	client, err := newOCIClient(l, &credentials)
	if err == nil {
		var compartments []OCICompartment
		compartments, err = client.listCompartments(ctx)
		if err == nil {
			return compartments, nil
		}
	}
	l.logOCILookupFailure(ctx, err)
	return []OCICompartment{}, nil
}

func (c *ociClient) listCompartments(ctx context.Context) ([]OCICompartment, error) {
	var tenancy struct{ Name string }
	if err := c.get(ctx, c.identityURL+"/tenancies/"+url.PathEscape(c.tenancy), nil, &tenancy); err != nil {
		return nil, err
	}
	rootName := "root"
	if tenancy.Name != "" {
		rootName = tenancy.Name + " (root)"
	}
	var compartments []OCICompartment
	if err := c.get(ctx, c.identityURL+"/compartments", url.Values{
		"compartmentId": {c.tenancy}, "compartmentIdInSubtree": {"true"}, "accessLevel": {"ANY"}, "lifecycleState": {"ACTIVE"},
	}, &compartments); err != nil {
		return nil, err
	}
	filtered := make([]OCICompartment, 0, len(compartments)+1)
	for _, compartment := range append([]OCICompartment{{ID: c.tenancy, Name: rootName}}, compartments...) {
		if err := c.get(ctx, c.vaultURL, url.Values{"compartmentId": {compartment.ID}, "limit": {"1"}}, nil); err == nil {
			filtered = append(filtered, compartment)
		}
	}
	return filtered, nil
}

func (l *Lookups) ListOCIVaults(ctx context.Context, actor *auth.Identity, id uuid.UUID, compartment string) ([]OCIResource, error) {
	credentials, err := l.ociCredentials(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	client, err := newOCIClient(l, &credentials)
	if err == nil {
		var vaults []OCIResource
		vaults, err = client.listResources(ctx, client.vaultURL, compartment, "ACTIVE")
		if err == nil {
			return vaults, nil
		}
	}
	l.logOCILookupFailure(ctx, err)
	return []OCIResource{}, nil
}

func (l *Lookups) ListOCIVaultKeys(ctx context.Context, actor *auth.Identity, id uuid.UUID, compartment, vault string) ([]OCIResource, error) {
	credentials, err := l.ociCredentials(ctx, actor, id)
	if err != nil {
		return nil, err
	}
	client, err := newOCIClient(l, &credentials)
	if err == nil {
		var keys []OCIResource
		keys, err = client.listVaultKeys(ctx, compartment, vault)
		if err == nil {
			return keys, nil
		}
	}
	l.logOCILookupFailure(ctx, err)
	return []OCIResource{}, nil
}

func (c *ociClient) listVaultKeys(ctx context.Context, compartment, vault string) ([]OCIResource, error) {
	var details struct{ ManagementEndpoint string }
	if err := c.get(ctx, c.vaultURL+"/"+url.PathEscape(vault), nil, &details); err != nil {
		return nil, err
	}
	endpoint, err := url.Parse(details.ManagementEndpoint)
	if err != nil || endpoint.RawQuery != "" || endpoint.ForceQuery {
		return nil, errors.New("invalid OCI vault management endpoint")
	}
	return c.listResources(ctx, trimTrailingSlash(endpoint.String())+"/20180608/keys", compartment, "ENABLED")
}

func (c *ociClient) listResources(ctx context.Context, endpoint, compartment, state string) ([]OCIResource, error) {
	var response []struct {
		OCIResource
		LifecycleState string
	}
	if err := c.get(ctx, endpoint, url.Values{"compartmentId": {compartment}}, &response); err != nil {
		return nil, err
	}
	resources := make([]OCIResource, 0, len(response))
	for _, resource := range response {
		if resource.LifecycleState == state {
			resources = append(resources, resource.OCIResource)
		}
	}
	return resources, nil
}

func (l *Lookups) logOCILookupFailure(ctx context.Context, err error) {
	l.logger.ErrorContext(ctx, "Failed to establish connection with OCI", slog.Int("status", responseStatus(err)))
}
