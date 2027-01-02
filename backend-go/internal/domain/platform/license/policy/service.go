package policy

import (
	"context"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	"github.com/infisical/api/internal/domain/platform/license/models"
)

// EntitlementsSource is the part of the License Server client the policy reads.
type EntitlementsSource interface {
	// GetEntitlements returns nil when the License Server is not configured or did not answer.
	GetEntitlements(ctx context.Context, org licenseserver.EntitlementOrg) *licenseserver.Entitlements
	RenewInstanceToken()
}

// Service decides what the instance and each cloud org are entitled to.
type Service struct {
	logger       *slog.Logger
	isCloud      bool
	licenseKey   LicenseKeyConfig
	entitlements EntitlementsSource
	publicKey    *rsa.PublicKey
	now          func() time.Time
}

func NewService(logger *slog.Logger, isCloud bool, licenseKey LicenseKeyConfig, entitlements EntitlementsSource) (*Service, error) {
	publicKey, err := parseLicensePublicKey(licensePublicKeyPEM)
	if err != nil {
		return nil, err
	}
	return &Service{
		logger: logger, isCloud: isCloud, licenseKey: licenseKey, entitlements: entitlements,
		publicKey: publicKey, now: time.Now,
	}, nil
}

// ResolveInstanceEntitlements never fails: a license that cannot be read leaves the community edition.
func (s *Service) ResolveInstanceEntitlements(ctx context.Context) *models.InstanceEntitlements {
	resolved, err := s.resolveInstanceEntitlements(ctx)
	if err != nil {
		s.logger.ErrorContext(ctx, "init-license: encountered an error when init license", "error", err)
	}
	if resolved != nil {
		return resolved
	}
	return s.community(models.InstanceTypeOnPrem)
}

func (s *Service) resolveInstanceEntitlements(ctx context.Context) (*models.InstanceEntitlements, error) {
	switch {
	case s.isCloud:
		return s.community(models.InstanceTypeCloud), nil
	case s.HasOnlineLicense():
		return s.readOnlineLicense(ctx)
	case s.licenseKey.IsOffline():
		return s.readOfflineLicense(ctx, s.licenseKey.LicenseKey)
	default:
		return nil, nil
	}
}

func (s *Service) HasOnlineLicense() bool { return !s.isCloud && s.licenseKey.IsOnline() }

func (s *Service) IsOffline() bool { return s.licenseKey.IsOffline() }

// RefreshInstanceEntitlements returns nil without error when the instance has no online license.
func (s *Service) RefreshInstanceEntitlements(ctx context.Context, renewToken bool) (*models.InstanceEntitlements, error) {
	if !s.HasOnlineLicense() {
		return nil, nil
	}
	if renewToken {
		s.entitlements.RenewInstanceToken()
	}
	return s.readOnlineLicense(ctx)
}

// FetchPlan fails when the License Server does not answer; the caller decides what to serve instead.
func (s *Service) FetchPlan(ctx context.Context, rootOrg licenseserver.EntitlementOrg) (*models.Plan, error) {
	entitlements := s.entitlements.GetEntitlements(ctx, rootOrg)
	if entitlements == nil {
		return nil, errors.New("License Server entitlements are unavailable")
	}
	return models.RestorePlan(CloudPlanFeatures(entitlements))
}

func (s *Service) FreePlan() *models.Plan {
	plan, err := models.RestorePlan(CloudPlanFeatures(nil))
	if err != nil {
		panic("policy.FreePlan: default features are not JSON: " + err.Error())
	}
	return plan
}

func (s *Service) community(instanceType models.InstanceType) *models.InstanceEntitlements {
	entitlements, err := models.RestoreInstanceEntitlements(instanceType, CommunityFeatures(), "")
	if err != nil {
		panic("policy.community: default features are not JSON: " + err.Error())
	}
	return entitlements
}

func (s *Service) readOnlineLicense(ctx context.Context) (*models.InstanceEntitlements, error) {
	entitlements := s.entitlements.GetEntitlements(ctx, licenseserver.EntitlementOrg{ID: licenseserver.SelfHostedLicenseOrgID})
	if entitlements == nil {
		return nil, errors.New("License Server v2 entitlements are unavailable")
	}
	return models.RestoreInstanceEntitlements(models.InstanceTypeEnterpriseOnPrem, SelfHostedLicenseFeatures(entitlements), "")
}

// readOfflineLicense returns nil without error for a license that fails verification or has expired.
func (s *Service) readOfflineLicense(ctx context.Context, licenseKey string) (*models.InstanceEntitlements, error) {
	contents, err := decodeOfflineKey(licenseKey)
	if err != nil {
		return nil, fmt.Errorf("policy.readOfflineLicense: %w", err)
	}
	if contents.Signature == nil || verifyOfflineLicense(contents.License, *contents.Signature, s.publicKey) != nil {
		s.logger.WarnContext(ctx, "Infisical EE offline license verification failed")
		return nil, nil
	}
	var license offlineLicense
	if err := json.Unmarshal(contents.License, &license); err != nil {
		return nil, fmt.Errorf("policy.readOfflineLicense: %w", err)
	}
	if hasTerminated(license.TerminatesAt, s.now()) {
		s.logger.WarnContext(ctx, "Infisical EE offline license has expired")
		return nil, nil
	}

	var features map[string]any
	if license.Version != nil && *license.Version == 2 && isJSONObject(license.Entitlements) {
		entitlements, err := licenseserver.ParseEntitlements(license.Entitlements)
		if err != nil {
			return nil, fmt.Errorf("policy.readOfflineLicense: %w", err)
		}
		features = SelfHostedLicenseFeatures(entitlements)
	} else {
		features = OfflineV1LicenseFeatures(license.Features)
	}
	// Licenses issued before the rename grant enterprise alerting under its old name.
	if granted, _ := license.Features["pamSlackNotifications"].(bool); granted {
		features["pamEnterpriseAlerting"] = true
	}
	features["slug"] = "enterprise"
	features["isOffline"] = true

	return models.RestoreInstanceEntitlements(models.InstanceTypeEnterpriseOnPremOffline, features, license.LicenseID)
}

func isJSONObject(raw json.RawMessage) bool {
	return len(raw) > 0 && raw[0] == '{'
}
