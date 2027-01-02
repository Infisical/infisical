package service

import (
	"context"
	"errors"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/domain/certificates/certauthority/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/x509util"
)

// CreateInternalInput creates an internal CA. FromGenericRoute is set by /cert-manager/ca/internal,
// which checked the project permission itself; the legacy /pki/ca route leaves it false and the
// service checks Create here.
type CreateInternalInput struct {
	ProjectID                             string
	ProjectSlug                           string
	Name                                  string
	HasDeleteProtection                   bool
	Type                                  models.InternalType
	FriendlyName                          string
	CommonName                            string
	Organization                          string
	OU                                    string
	Country                               string
	Province                              string
	Locality                              string
	NotBefore                             *time.Time
	NotAfter                              *time.Time
	MaxPathLength                         *int
	KeyAlgorithm                          x509util.KeyAlgorithm
	KeySource                             models.KeySource
	CrlDistributionPointUrls              []string
	DisableManagedCrlDistributionPointUrl bool
	IsOcspEnabled                         *bool
	CrlValidityDays                       *int
	FromGenericRoute                      bool
}

func duplicateName(name string) error {
	return errutil.BadRequest("A certificate authority named '%s' already exists in this organization. Choose a different name.", name)
}

func (s *Service) resolveProjectID(ctx context.Context, actor *auth.Identity, in CreateInternalInput) (string, error) {
	if in.ProjectID != "" {
		return in.ProjectID, nil
	}
	if in.ProjectSlug != "" {
		id, err := s.deps.Projects.IDBySlug(ctx, actor.OrgID, in.ProjectSlug)
		if err != nil {
			return "", err
		}
		if id == "" {
			return "", errutil.NotFound("Project with slug '%s' not found", in.ProjectSlug)
		}
		return id, nil
	}
	return "", errutil.BadRequest("Either projectId or projectSlug is required")
}

// assertQuota applies the two independent CA caps: every type, and internal CAs only.
func (s *Service) assertQuota(ctx context.Context, plan Plan, orgID uuid.UUID, isInternal bool) error {
	var countOrg *uuid.UUID
	scopeNote := " across this instance"
	if !s.deps.Licenses.InstanceWidePkiQuota() {
		countOrg, scopeNote = &orgID, ""
	}
	if limit := plan.Limit(licensemodels.LimitCertificateAuthorities); limit != nil {
		used, err := s.deps.Store.CountInOrgTree(ctx, countOrg, false)
		if err != nil {
			return err
		}
		if plan.Exceeds(licensemodels.LimitCertificateAuthorities, used, 1) {
			return errutil.BadRequest("Failed to create certificate authority due to plan limit reached (%d of %d certificate authorities%s). Upgrade plan to add more certificate authorities.", used, *limit, scopeNote)
		}
	}
	if limit := plan.Limit(licensemodels.LimitInternalCertificateAuthorities); isInternal && limit != nil {
		used, err := s.deps.Store.CountInOrgTree(ctx, countOrg, true)
		if err != nil {
			return err
		}
		if plan.Exceeds(licensemodels.LimitInternalCertificateAuthorities, used, 1) {
			return errutil.BadRequest("Failed to create internal certificate authority due to plan limit reached (%d of %d internal certificate authorities%s). Upgrade plan to add more internal certificate authorities.", used, *limit, scopeNote)
		}
	}
	return nil
}

func assertCaValidityDates(notBefore, notAfter time.Time, now time.Time) error {
	if !notAfter.After(now) {
		return errutil.BadRequest("CA notAfter date (%s) must be in the future", isoTime(notAfter))
	}
	if !notAfter.After(notBefore) {
		return errutil.BadRequest("CA notAfter date (%s) must be after its notBefore date (%s)", isoTime(notAfter), isoTime(notBefore))
	}
	return nil
}

func isoTime(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }

// CreateInternal creates a root or intermediate CA with a key Infisical generates and holds. A root CA
// given notAfter gets its self-signed certificate at once; every CA starts with an empty CRL.
func (s *Service) CreateInternal(ctx context.Context, actor *auth.Identity, in CreateInternalInput) (*models.CA, error) {
	projectID, err := s.resolveProjectID(ctx, actor, in)
	if err != nil {
		return nil, err
	}
	if !in.FromGenericRoute {
		if err := s.deps.Permission.AssertCA(ctx, actor, projectID, ProjectActionCreate, in.CommonName); err != nil {
			return nil, err
		}
	}
	if in.KeyAlgorithm.IsSLHDSA() {
		return nil, errutil.BadRequest("SLH-DSA algorithms are not currently supported for CA creation. Use ML-DSA instead.")
	}
	plan, orgID, err := s.plan(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if in.KeyAlgorithm.IsPQC() {
		return nil, errutil.NotImplemented("Post-quantum CA key algorithms are not available in this server yet")
	}
	if in.KeySource.IsExternal() {
		return nil, errutil.NotImplemented("CA keys held in %s are not available in this server yet", in.KeySource)
	}
	if err := s.assertQuota(ctx, plan, orgID, true); err != nil {
		return nil, err
	}
	crlAllowed, ocspAllowed := plan.Has(licensemodels.FeatureCaCrl), plan.Has(licensemodels.FeaturePkiOcsp)
	if len(in.CrlDistributionPointUrls) > 0 && !crlAllowed {
		return nil, errutil.BadRequest("Failed to create certificate authority with CRL distribution points due to plan restriction. Upgrade plan to use certificate revocation lists.")
	}
	if in.IsOcspEnabled != nil && *in.IsOcspEnabled && !ocspAllowed {
		return nil, errutil.BadRequest("Failed to create certificate authority with OCSP enabled due to plan restriction. Upgrade plan to use OCSP.")
	}
	isOcspEnabled := ocspAllowed
	if in.IsOcspEnabled != nil {
		isOcspEnabled = *in.IsOcspEnabled
	}
	crlValidityDays := models.DefaultCrlValidityDays
	if in.CrlValidityDays != nil {
		crlValidityDays = *in.CrlValidityDays
	}
	if crlValidityDays != models.DefaultCrlValidityDays && !crlAllowed {
		return nil, errutil.BadRequest("Failed to create certificate authority with a custom CRL validity period due to plan restriction. Upgrade plan to configure CRL validity.")
	}

	now := s.deps.Now()
	isRoot := in.Type == models.InternalRoot
	var notBefore time.Time
	if isRoot && in.NotAfter != nil {
		notBefore = now
		if in.NotBefore != nil {
			notBefore = *in.NotBefore
		}
		if err := assertCaValidityDates(notBefore, *in.NotAfter, now); err != nil {
			return nil, err
		}
	}

	name, err := x509util.BuildName(x509util.DNParts{
		CommonName: in.CommonName, Organization: in.Organization, OU: in.OU,
		Country: in.Country, Province: in.Province, Locality: in.Locality,
	})
	if err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	dn := name.String()
	if n := len([]rune(dn)); n > models.TextColumnMaxLength {
		return nil, errutil.BadRequest("The combined subject (%d characters) cannot exceed %d characters. Shorten the commonName, organization, ou, country, province, or locality fields.", n, models.TextColumnMaxLength)
	}
	dnDER, err := name.DER()
	if err != nil {
		return nil, err
	}
	friendlyName := in.FriendlyName
	if friendlyName == "" {
		friendlyName = dn
	}
	caName := in.Name
	if caName == "" {
		caName = models.DefaultName(friendlyName, nanoid.AlphaNumeric(8))
	}

	key, err := x509util.GenerateKey(in.KeyAlgorithm)
	if err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	encryptedKey, err := s.sealPrivateKey(ctx, projectID, key)
	if err != nil {
		return nil, err
	}

	internal := models.Internal{
		Type: in.Type, FriendlyName: friendlyName, Organization: in.Organization, OU: in.OU, Country: in.Country,
		Province: in.Province, Locality: in.Locality, CommonName: in.CommonName, DN: dn,
		KeyAlgorithm: string(in.KeyAlgorithm), CrlDistributionPointUrls: in.CrlDistributionPointUrls,
		DisableManagedCrlDistributionPointUrl: in.DisableManagedCrlDistributionPointUrl,
		IsOcspEnabled:                         isOcspEnabled, CrlValidityDays: crlValidityDays,
	}
	if isRoot {
		internal.MaxPathLength = in.MaxPathLength
	}
	ca, err := models.NewInternal(models.NewInternalInput{
		ProjectID: projectID, Name: caName, HasDeleteProtection: in.HasDeleteProtection, Internal: internal,
	})
	if err != nil {
		return nil, err
	}

	var rootCert *issuedCACert
	var caNotAfter *time.Time
	if isRoot && in.NotAfter != nil {
		serial, err := x509util.NewSerialNumber()
		if err != nil {
			return nil, err
		}
		cert, der, err := selfSignedCACertificate(caCertificateInput{
			Signer: key, KeyAlgorithm: in.KeyAlgorithm, SubjectDER: dnDER, NotBefore: notBefore,
			NotAfter: *in.NotAfter, MaxPathLength: in.MaxPathLength, SerialNumber: serial,
		})
		if err != nil {
			return nil, err
		}
		if rootCert, err = s.sealCACert(ctx, projectID, der, nil); err != nil {
			return nil, err
		}
		rootCert.Cert = cert
		rootCert.SerialNumber = serial
		caNotAfter = in.NotAfter
	}

	crlNumber := nextCrlNumber(0, now)
	nextUpdate, err := crlNextUpdate(now, crlValidityDays, caNotAfter)
	if err != nil {
		return nil, err
	}
	var issuer *crlIssuer
	if rootCert != nil {
		issuer = &crlIssuer{Cert: rootCert.Cert}
	}
	crlDER, err := buildCrl(crlInput{
		Signer: key, KeyAlgorithm: in.KeyAlgorithm, Issuer: issuer.cert(), IssuerDN: dnDER,
		Number: crlNumber, ThisUpdate: now, NextUpdate: nextUpdate,
	})
	if err != nil {
		return nil, err
	}
	encryptedCrl, err := s.deps.Keys.Encrypt(ctx, projectID, crlDER)
	if err != nil {
		return nil, err
	}

	var created *models.CA
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, tx *pgtx.Tx) error {
		saved, err := st.CAs.Create(ctx, ca)
		if errors.Is(err, store.ErrDuplicateName) {
			return duplicateName(caName)
		}
		if err != nil {
			return err
		}
		secret, err := st.CAs.CreateSecret(ctx, &models.Secret{
			CaID: saved.ID(), EncryptedPrivateKey: encryptedKey, KeySource: models.KeySourceInfisical,
		})
		if err != nil {
			return err
		}
		if rootCert != nil {
			certRow, err := st.CAs.CreateCert(ctx, &models.Cert{
				CaID: saved.ID(), EncryptedCertificate: rootCert.EncryptedCertificate,
				EncryptedCertificateChain: rootCert.EncryptedChain, Version: 1, CaSecretID: secret.ID,
			})
			if err != nil {
				return err
			}
			if err := saved.InstallCertificate(models.InstalledCertificate{
				CertID: certRow.ID, SerialNumber: rootCert.SerialNumber, NotBefore: rootCert.Cert.NotBefore,
				NotAfter: rootCert.Cert.NotAfter,
			}); err != nil {
				return err
			}
			if saved, err = st.CAs.Save(ctx, saved); err != nil {
				return err
			}
		}
		thisUpdate := now
		if _, err := st.CAs.CreateCrl(ctx, &models.Crl{
			CaID: saved.ID(), EncryptedCrl: encryptedCrl, CaSecretID: secret.ID,
			ThisUpdate: &thisUpdate, NextUpdate: &nextUpdate, CrlNumber: crlNumber,
		}); err != nil {
			return err
		}
		if err := s.deps.Access.GrantCreator(ctx, tx, actor, projectID, saved.ID()); err != nil {
			return err
		}
		created = saved
		return nil
	})
	if err != nil {
		return nil, err
	}
	return created, nil
}

// addedUrls lists the URLs of next that current does not have.
func addedUrls(current, next []string) []string {
	var added []string
	for _, u := range next {
		if !slices.Contains(current, u) {
			added = append(added, u)
		}
	}
	return added
}
