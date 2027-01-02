package handler

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/service"
)

type signerJSON struct {
	ID                         uuid.UUID       `json:"id"`
	ProjectID                  string          `json:"projectId"`
	Name                       string          `json:"name"`
	Description                *string         `json:"description"`
	Status                     string          `json:"status"`
	CertificateID              *uuid.UUID      `json:"certificateId"`
	ApprovalPolicyID           *uuid.UUID      `json:"approvalPolicyId"`
	LastSignedAt               *time.Time      `json:"lastSignedAt"`
	CreatedAt                  time.Time       `json:"createdAt"`
	UpdatedAt                  time.Time       `json:"updatedAt"`
	CaID                       *uuid.UUID      `json:"caId"`
	CommonName                 *string         `json:"commonName"`
	CertificateTTLDays         *int            `json:"certificateTtlDays"`
	CertificateRenewBeforeDays *int            `json:"certificateRenewBeforeDays"`
	CertificateFailureReason   *string         `json:"certificateFailureReason"`
	KeyAlgorithm               string          `json:"keyAlgorithm"`
	ExternalCaConfig           json.RawMessage `json:"externalCaConfig"`
	NextAutoRenewalAt          *time.Time      `json:"nextAutoRenewalAt"`
}

func toSigner(s *models.Signer, status models.Status) signerJSON {
	rec := s.Record()
	var caConfig json.RawMessage
	if len(rec.ExternalCaConfig) > 0 {
		caConfig = rec.ExternalCaConfig
	} else {
		caConfig = json.RawMessage("null")
	}
	return signerJSON{
		ID: rec.ID, ProjectID: rec.ProjectID, Name: rec.Name, Description: rec.Description, Status: string(status),
		CertificateID: rec.CertificateID, ApprovalPolicyID: rec.ApprovalPolicyID, LastSignedAt: rec.LastSignedAt,
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, CaID: rec.CaID, CommonName: rec.CommonName,
		CertificateTTLDays: rec.CertificateTTLDays, CertificateRenewBeforeDays: rec.CertificateRenewBeforeDays,
		CertificateFailureReason: rec.CertificateFailureReason, KeyAlgorithm: rec.KeyAlgorithm,
		ExternalCaConfig: caConfig, NextAutoRenewalAt: rec.NextAutoRenewalAt,
	}
}

func toSignerRow(s *models.Signer) signerJSON { return toSigner(s, s.Status()) }

type listItemJSON struct {
	signerJSON
	CertificateCommonName     *string    `json:"certificateCommonName"`
	CertificateSerialNumber   *string    `json:"certificateSerialNumber"`
	CertificateNotAfter       *time.Time `json:"certificateNotAfter"`
	ApprovalPolicyName        *string    `json:"approvalPolicyName"`
	HasOpenCertificateRequest bool       `json:"hasOpenCertificateRequest"`
}

func toListItem(item models.ListItem, now time.Time) listItemJSON {
	return listItemJSON{
		signerJSON:                toSigner(item.Signer, item.EffectiveStatus(now)),
		CertificateCommonName:     item.Certificate.CommonName,
		CertificateSerialNumber:   item.Certificate.SerialNumber,
		CertificateNotAfter:       item.Certificate.NotAfter,
		ApprovalPolicyName:        item.ApprovalPolicyName,
		HasOpenCertificateRequest: item.HasOpenCertificateRequest,
	}
}

type externalOrderJSON struct {
	Provider string  `json:"provider"`
	OrderID  int64   `json:"orderId"`
	Status   *string `json:"status"`
}

func toExternalOrder(o *models.ExternalOrder) *externalOrderJSON {
	if o == nil {
		return nil
	}
	return &externalOrderJSON{Provider: o.Provider, OrderID: o.OrderID, Status: o.Status}
}

type authorityJSON struct {
	ID     uuid.UUID `json:"id"`
	Name   string    `json:"name"`
	Status string    `json:"status"`
	Type   string    `json:"type"`
}

type certificateRequestJSON struct {
	Status        string             `json:"status"`
	FailureReason *string            `json:"failureReason"`
	ExternalOrder *externalOrderJSON `json:"externalOrder"`
}

type revocationJSON struct {
	Status        string  `json:"status"`
	CaRequestID   *int    `json:"caRequestId"`
	FailureReason *string `json:"failureReason"`
}

type signerDetailJSON struct {
	signerJSON
	CertificateCommonName     *string                 `json:"certificateCommonName"`
	CertificateSerialNumber   *string                 `json:"certificateSerialNumber"`
	CertificateNotAfter       *time.Time              `json:"certificateNotAfter"`
	CertificateNotBefore      *time.Time              `json:"certificateNotBefore"`
	CertificateKeyAlgorithm   *string                 `json:"certificateKeyAlgorithm"`
	CertificateKeySource      *string                 `json:"certificateKeySource"`
	CertificateHsmConnectorID *string                 `json:"certificateHsmConnectorId"`
	CertificateHsmKeyLabel    *string                 `json:"certificateHsmKeyLabel"`
	CertificateStatus         *string                 `json:"certificateStatus"`
	CertificateCaID           *string                 `json:"certificateCaId"`
	CaType                    *string                 `json:"caType"`
	CertificateAuthority      *authorityJSON          `json:"certificateAuthority"`
	ApprovalPolicyName        *string                 `json:"approvalPolicyName"`
	ExternalOrder             *externalOrderJSON      `json:"externalOrder"`
	HasOpenCertificateRequest bool                    `json:"hasOpenCertificateRequest"`
	CertificateRequest        *certificateRequestJSON `json:"certificateRequest"`
	Revocation                *revocationJSON         `json:"revocation"`
}

func toDetail(o *service.Overview) signerDetailJSON {
	d := o.Detail
	cert := d.Certificate
	out := signerDetailJSON{
		signerJSON:                toSigner(d.Signer, o.Status),
		CertificateCommonName:     cert.CommonName,
		CertificateSerialNumber:   cert.SerialNumber,
		CertificateNotAfter:       cert.NotAfter,
		CertificateNotBefore:      cert.NotBefore,
		CertificateKeyAlgorithm:   o.CertificateFrom.KeyAlgorithm,
		CertificateKeySource:      o.CertificateFrom.KeySource,
		CertificateHsmConnectorID: o.CertificateFrom.HsmConnectorID,
		CertificateHsmKeyLabel:    o.CertificateFrom.HsmKeyLabel,
		CertificateStatus:         cert.Status,
		CertificateCaID:           cert.CaID,
		CaType:                    d.CaType,
		ApprovalPolicyName:        d.ApprovalPolicyName,
		ExternalOrder:             toExternalOrder(o.ExternalOrder),
		HasOpenCertificateRequest: d.HasOpenCertificateRequest,
	}
	if ca := d.SignerCa; ca != nil {
		out.CertificateAuthority = &authorityJSON{ID: ca.ID, Name: ca.Name, Status: ca.Status, Type: ca.Type}
	}
	if r := o.Request; r != nil {
		out.CertificateRequest = &certificateRequestJSON{
			Status: r.ClientStatus(), FailureReason: r.FailureReason, ExternalOrder: toExternalOrder(r.ExternalOrder()),
		}
	}
	if r := o.Revocation; r != nil {
		out.Revocation = &revocationJSON{Status: r.Status, CaRequestID: r.CaRequestID, FailureReason: r.FailureReason}
	}
	return out
}

type membershipRoleJSON struct {
	Role           string  `json:"role"`
	CustomRoleSlug *string `json:"customRoleSlug"`
}

type heldMembershipJSON struct {
	ID              uuid.UUID            `json:"id"`
	ActorUserID     *uuid.UUID           `json:"actorUserId"`
	ActorIdentityID *uuid.UUID           `json:"actorIdentityId"`
	ActorGroupID    *uuid.UUID           `json:"actorGroupId"`
	Roles           []membershipRoleJSON `json:"roles"`
}

func toHeldMemberships(memberships []models.Membership) []heldMembershipJSON {
	out := make([]heldMembershipJSON, len(memberships))
	for i, m := range memberships {
		roles := make([]membershipRoleJSON, len(m.Roles))
		for j, r := range m.Roles {
			roles[j] = membershipRoleJSON{Role: r.Role, CustomRoleSlug: r.CustomRoleSlug}
		}
		out[i] = heldMembershipJSON{ID: m.ID, ActorUserID: m.UserID, ActorIdentityID: m.IdentityID, ActorGroupID: m.GroupID, Roles: roles}
	}
	return out
}

type operationJSON struct {
	ID                uuid.UUID       `json:"id"`
	SignerID          uuid.UUID       `json:"signerId"`
	ProjectID         string          `json:"projectId"`
	Status            string          `json:"status"`
	SigningAlgorithm  string          `json:"signingAlgorithm"`
	DataHash          string          `json:"dataHash"`
	ActorType         string          `json:"actorType"`
	ActorID           uuid.UUID       `json:"actorId"`
	ActorName         *string         `json:"actorName"`
	ApprovalGrantID   *uuid.UUID      `json:"approvalGrantId"`
	ClientMetadata    json.RawMessage `json:"clientMetadata"`
	ErrorMessage      *string         `json:"errorMessage"`
	CreatedAt         time.Time       `json:"createdAt"`
	ActorMembershipID *uuid.UUID      `json:"actorMembershipId"`
}

func toOperation(op *models.Operation) operationJSON {
	metadata := json.RawMessage("null")
	if len(op.ClientMetadata) > 0 {
		metadata = op.ClientMetadata
	}
	return operationJSON{
		ID: op.ID, SignerID: op.SignerID, ProjectID: op.ProjectID, Status: string(op.Status),
		SigningAlgorithm: op.SigningAlgorithm, DataHash: op.DataHash, ActorType: op.ActorType, ActorID: op.ActorID,
		ActorName: op.DisplayActorName(), ApprovalGrantID: op.ApprovalGrantID, ClientMetadata: metadata,
		ErrorMessage: op.ErrorMessage, CreatedAt: op.CreatedAt, ActorMembershipID: op.Actor.ProjectMembershipID,
	}
}
