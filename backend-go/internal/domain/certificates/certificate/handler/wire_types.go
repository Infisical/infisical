package handler

import (
	"encoding/json"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/domain/certificates/certificate/service"
)

// Certificate is SanitizedCertificateSchema: the certificates row without the quota bookkeeping
// columns and without who revoked or deleted it.
type Certificate struct {
	ID                        uuid.UUID       `json:"id"`
	CreatedAt                 Time            `json:"createdAt"`
	UpdatedAt                 Time            `json:"updatedAt"`
	CaID                      *uuid.UUID      `json:"caId"`
	CertificateTemplateID     *uuid.UUID      `json:"certificateTemplateId"`
	Status                    string          `json:"status"`
	SerialNumber              string          `json:"serialNumber"`
	FriendlyName              string          `json:"friendlyName"`
	CommonName                string          `json:"commonName"`
	NotBefore                 Time            `json:"notBefore"`
	NotAfter                  Time            `json:"notAfter"`
	RevokedAt                 *Time           `json:"revokedAt"`
	RevocationReason          *int            `json:"revocationReason"`
	AltNames                  *string         `json:"altNames"`
	CaCertID                  *uuid.UUID      `json:"caCertId"`
	KeyUsages                 []string        `json:"keyUsages"`
	ExtendedKeyUsages         []string        `json:"extendedKeyUsages"`
	ProjectID                 string          `json:"projectId"`
	PkiSubscriberID           *uuid.UUID      `json:"pkiSubscriberId"`
	ProfileID                 *uuid.UUID      `json:"profileId"`
	RenewBeforeDays           *int            `json:"renewBeforeDays"`
	RenewedFromCertificateID  *uuid.UUID      `json:"renewedFromCertificateId"`
	RenewedByCertificateID    *uuid.UUID      `json:"renewedByCertificateId"`
	RenewalError              *string         `json:"renewalError"`
	KeyAlgorithm              *string         `json:"keyAlgorithm"`
	SignatureAlgorithm        *string         `json:"signatureAlgorithm"`
	SubjectOrganization       *string         `json:"subjectOrganization"`
	SubjectOrganizationalUnit *string         `json:"subjectOrganizationalUnit"`
	SubjectCountry            *string         `json:"subjectCountry"`
	SubjectState              *string         `json:"subjectState"`
	SubjectLocality           *string         `json:"subjectLocality"`
	SubjectDomainComponents   *string         `json:"subjectDomainComponents"`
	FingerprintSha256         *string         `json:"fingerprintSha256"`
	FingerprintSha1           *string         `json:"fingerprintSha1"`
	IsCA                      *bool           `json:"isCA"`
	PathLength                *int            `json:"pathLength"`
	Source                    *string         `json:"source"`
	DiscoveryMetadata         json.RawMessage `json:"discoveryMetadata"`
	ExternalMetadata          json.RawMessage `json:"externalMetadata"`
	CustomExtensions          json.RawMessage `json:"customExtensions"`
	ApplicationID             *uuid.UUID      `json:"applicationId"`
	KeySource                 string          `json:"keySource"`
	HsmConnectorID            *uuid.UUID      `json:"hsmConnectorId"`
	HsmKeyLabel               *string         `json:"hsmKeyLabel"`
	HsmKeyID                  *string         `json:"hsmKeyId"`
	HsmPublicKeySpki          Buffer          `json:"hsmPublicKeySpki"`
	OrderID                   uuid.UUID       `json:"orderId"`
	DeletedAt                 *Time           `json:"deletedAt"`
	DeletedByActorType        *string         `json:"deletedByActorType"`
	DeletedByActorID          *uuid.UUID      `json:"deletedByActorId"`
}

func rawJSON(b []byte) json.RawMessage {
	if len(b) == 0 {
		return json.RawMessage("null")
	}
	return b
}

func toCertificate(c *models.Certificate) Certificate {
	r := c.Record()
	return Certificate{
		ID: r.ID, CreatedAt: jsTime(r.CreatedAt), UpdatedAt: jsTime(r.UpdatedAt), CaID: r.CaID, CertificateTemplateID: r.CertificateTemplateID,
		Status: string(r.Status), SerialNumber: r.SerialNumber, FriendlyName: r.FriendlyName, CommonName: r.CommonName,
		NotBefore: jsTime(r.NotBefore), NotAfter: jsTime(r.NotAfter), RevokedAt: jsTimePtr(r.RevokedAt), RevocationReason: r.RevocationReason,
		AltNames: r.AltNames, CaCertID: r.CaCertID, KeyUsages: r.KeyUsages, ExtendedKeyUsages: r.ExtendedKeyUsages,
		ProjectID: r.ProjectID, PkiSubscriberID: r.PkiSubscriberID, ProfileID: r.ProfileID,
		RenewBeforeDays: r.RenewBeforeDays, RenewedFromCertificateID: r.RenewedFromCertificateID,
		RenewedByCertificateID: r.RenewedByCertificateID, RenewalError: r.RenewalError, KeyAlgorithm: r.KeyAlgorithm,
		SignatureAlgorithm: r.SignatureAlgorithm, SubjectOrganization: r.SubjectOrganization,
		SubjectOrganizationalUnit: r.SubjectOrganizationalUnit, SubjectCountry: r.SubjectCountry,
		SubjectState: r.SubjectState, SubjectLocality: r.SubjectLocality,
		SubjectDomainComponents: r.SubjectDomainComponents, FingerprintSha256: r.FingerprintSha256,
		FingerprintSha1: r.FingerprintSha1, IsCA: r.IsCA, PathLength: r.PathLength, Source: r.Source,
		DiscoveryMetadata: rawJSON(r.DiscoveryMetadata), ExternalMetadata: rawJSON(r.ExternalMetadata),
		CustomExtensions: rawJSON(r.CustomExtensions), ApplicationID: r.ApplicationID, KeySource: r.KeySource,
		HsmConnectorID: r.HsmConnectorID, HsmKeyLabel: r.HsmKeyLabel, HsmKeyID: r.HsmKeyID,
		HsmPublicKeySpki: Buffer(r.HsmPublicKeySpki), OrderID: r.OrderID, DeletedAt: jsTimePtr(r.DeletedAt),
		DeletedByActorType: r.DeletedByActorType, DeletedByActorID: r.DeletedByActorID,
	}
}

type Subject struct {
	CommonName         string   `json:"commonName,omitempty"`
	Organization       string   `json:"organization,omitempty"`
	OrganizationalUnit string   `json:"organizationalUnit,omitempty"`
	Country            string   `json:"country,omitempty"`
	State              string   `json:"state,omitempty"`
	Locality           string   `json:"locality,omitempty"`
	DomainComponents   []string `json:"domainComponents,omitempty"`
}

type Fingerprints struct {
	Sha256 string `json:"sha256"`
	Sha1   string `json:"sha1,omitempty"`
}

type BasicConstraints struct {
	IsCA       bool `json:"isCA"`
	PathLength *int `json:"pathLength,omitempty"`
}

type MetadataEntry struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

// CertificateDetails is the Get certificate response: the sanitized row plus what the inventory joins
// and derives for it.
type CertificateDetails struct {
	Certificate
	Subject                    *Subject          `json:"subject,omitempty"`
	Fingerprints               *Fingerprints     `json:"fingerprints,omitempty"`
	BasicConstraints           *BasicConstraints `json:"basicConstraints,omitempty"`
	CaName                     *string           `json:"caName"`
	CaType                     *string           `json:"caType"`
	ProfileName                *string           `json:"profileName"`
	ApplicationName            *string           `json:"applicationName"`
	HasPrivateKey              bool              `json:"hasPrivateKey"`
	CanRenewFromCsr            bool              `json:"canRenewFromCsr"`
	EnrollmentType             *string           `json:"enrollmentType"`
	IsRenewedByClient          bool              `json:"isRenewedByClient"`
	LatestRenewalCertificateID *uuid.UUID        `json:"latestRenewalCertificateId"`
	DeletedByActorName         *string           `json:"deletedByActorName"`
	DeletedVia                 *string           `json:"deletedVia"`
	RevokedByActorType         *string           `json:"revokedByActorType"`
	RevokedByActorID           *uuid.UUID        `json:"revokedByActorId"`
	RevokedByActorName         *string           `json:"revokedByActorName"`
	RevokedVia                 *string           `json:"revokedVia"`
	RenewedAt                  *Time             `json:"renewedAt"`
	RenewedByActorType         *string           `json:"renewedByActorType"`
	RenewedByActorID           *string           `json:"renewedByActorId"`
	RenewedByActorName         *string           `json:"renewedByActorName"`
	RenewedVia                 *string           `json:"renewedVia"`
	Metadata                   []MetadataEntry   `json:"metadata"`
}

func toCertificateDetails(v *service.View) CertificateDetails {
	d := v.Details
	r := d.Certificate.Record()
	out := CertificateDetails{
		Certificate: toCertificate(d.Certificate), CaName: d.CaName, ProfileName: d.ProfileName,
		ApplicationName: d.ApplicationName, HasPrivateKey: d.HasPrivateKey, CanRenewFromCsr: d.CanRenewFromCsr,
		EnrollmentType: d.EnrollmentType, IsRenewedByClient: d.IsRenewedByClient,
		LatestRenewalCertificateID: v.LatestRenewalCertificateID, DeletedByActorName: v.DeletedByActorName,
		DeletedVia: r.DeletedVia, RevokedByActorType: r.RevokedByActorType, RevokedByActorID: r.RevokedByActorID,
		RevokedByActorName: r.RevokedByActorName, RevokedVia: r.RevokedVia, RenewedAt: jsTimePtr(v.Renewal.RenewedAt),
		RenewedByActorType: v.Renewal.ActorType, RenewedByActorID: v.Renewal.ActorID,
		RenewedByActorName: v.Renewal.ActorName, RenewedVia: v.Renewal.RenewedVia,
		Metadata: make([]MetadataEntry, 0, len(v.Metadata)),
	}
	if d.CaType != nil {
		t := string(*d.CaType)
		out.CaType = &t
	}
	if s := v.Subject; s != nil {
		out.Subject = &Subject{CommonName: s.CommonName, Organization: s.Organization, OrganizationalUnit: s.OrganizationalUnit,
			Country: s.Country, State: s.State, Locality: s.Locality, DomainComponents: s.DomainComponents}
	}
	if f := v.Fingerprints; f != nil {
		out.Fingerprints = &Fingerprints{Sha256: f.Sha256, Sha1: f.Sha1}
	}
	if b := v.BasicConstraints; b != nil {
		out.BasicConstraints = &BasicConstraints{IsCA: b.IsCA, PathLength: b.PathLength}
	}
	for _, m := range v.Metadata {
		out.Metadata = append(out.Metadata, MetadataEntry{Key: m.Key, Value: m.Value})
	}
	return out
}
