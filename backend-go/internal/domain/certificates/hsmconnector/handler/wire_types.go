package handler

import (
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/hsmconnector/models"
	"github.com/infisical/api/internal/domain/certificates/hsmconnector/service"
	"github.com/infisical/api/internal/platform/errutil"
)

// hsmConnector is the wire shape (HsmConnectorSanitizedSchema): the PIN never leaves the server.
type hsmConnector struct {
	ID            uuid.UUID  `json:"id"`
	Name          string     `json:"name"`
	Description   *string    `json:"description"`
	ProjectID     string     `json:"projectId"`
	GatewayID     *uuid.UUID `json:"gatewayId"`
	GatewayPoolID *uuid.UUID `json:"gatewayPoolId"`
	SlotLabel     string     `json:"slotLabel"`
	KeyNamePrefix *string    `json:"keyNamePrefix"`
	CreatedAt     time.Time  `json:"createdAt"`
	UpdatedAt     time.Time  `json:"updatedAt"`
}

func toConnector(v *service.View) hsmConnector {
	rec := v.Connector.Record()
	return hsmConnector{
		ID: rec.ID, Name: rec.Name, Description: rec.Description, ProjectID: rec.ProjectID,
		GatewayID: rec.GatewayID, GatewayPoolID: rec.GatewayPoolID, SlotLabel: v.SlotLabel,
		KeyNamePrefix: v.KeyNamePrefix, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
	}
}

type (
	createReq struct {
		ProjectID *string `query:"projectId" doc:"The Certificate Manager project to create the connector in. Defaults to the organization's active one."`
		Body      struct {
			ProjectID     *string    `json:"projectId"`
			Name          string     `json:"name"`
			Description   *string    `json:"description"`
			GatewayID     *uuid.UUID `json:"gatewayId"`
			GatewayPoolID *uuid.UUID `json:"gatewayPoolId"`
			Credentials   struct {
				SlotLabel     string  `json:"slotLabel"`
				Pin           string  `json:"pin"`
				KeyNamePrefix *string `json:"keyNamePrefix"`
			} `json:"credentials"`
		}
	}
	listReq struct {
		ProjectID *string `query:"projectId"`
	}
	listRes struct {
		HsmConnectors []hsmConnector `json:"hsmConnectors"`
	}
	connectorReq struct {
		ConnectorID uuid.UUID `path:"connectorId"`
		ProjectID   *string   `query:"projectId"`
	}
	connectorRes struct {
		HsmConnector hsmConnector `json:"hsmConnector"`
	}
	updateReq struct {
		ConnectorID uuid.UUID `path:"connectorId"`
		ProjectID   *string   `query:"projectId"`
		Body        struct {
			ProjectID     *string    `json:"projectId"`
			Name          *string    `json:"name"`
			Description   *string    `json:"description"`
			GatewayID     *uuid.UUID `json:"gatewayId"`
			GatewayPoolID *uuid.UUID `json:"gatewayPoolId"`
			Credentials   *struct {
				SlotLabel     *string `json:"slotLabel"`
				Pin           *string `json:"pin"`
				KeyNamePrefix *string `json:"keyNamePrefix"`
			} `json:"credentials"`
		}
	}
	deleteRes struct {
		ID uuid.UUID `json:"id"`
	}
	linkedResourcesReq struct {
		ConnectorID uuid.UUID `path:"connectorId"`
		ProjectID   *string   `query:"projectId"`
		Offset      int       `query:"offset" default:"0" validate:"min=0"`
		Limit       int       `query:"limit" default:"20" validate:"min=1,max=100"`
	}
	keysReq struct {
		ConnectorID uuid.UUID `path:"connectorId"`
		ProjectID   *string   `query:"projectId"`
		Label       string    `query:"label" doc:"The exact label (CKA_LABEL) of the private keys to look up."`
	}
	hsmKey struct {
		KeyID        string `json:"keyId" doc:"The hex-encoded PKCS#11 key ID (CKA_ID). Empty when the key has none."`
		KeyAlgorithm string `json:"keyAlgorithm" doc:"The key's algorithm, such as RSA_3072 or ECC_P256. Empty when it can't be determined."`
	}
	keysRes struct {
		Keys []hsmKey `json:"keys" doc:"The private keys in the HSM Connector's slot that have the label, sorted by key ID."`
	}
)

// testMember is one gateway's outcome: slotInfo when ok, errorCode and errorMessage otherwise.
type testMember struct {
	GatewayID    uuid.UUID `json:"gatewayId"`
	OK           bool      `json:"ok"`
	SlotInfo     *slotInfo `json:"slotInfo,omitempty"`
	ErrorCode    *string   `json:"errorCode,omitempty"`
	ErrorMessage *string   `json:"errorMessage,omitempty"`
}

type slotInfo struct {
	Manufacturer string `json:"manufacturer"`
	Model        string `json:"model"`
	Firmware     string `json:"firmware"`
}

type testRes struct {
	OK      bool         `json:"ok"`
	Members []testMember `json:"members"`
}

func toTestRes(result *models.TestResult) *testRes {
	res := &testRes{OK: result.OK, Members: make([]testMember, len(result.Members))}
	for i, m := range result.Members {
		member := testMember{GatewayID: m.GatewayID, OK: m.OK}
		if m.OK {
			member.SlotInfo = &slotInfo{Manufacturer: m.SlotInfo.Manufacturer, Model: m.SlotInfo.Model, Firmware: m.SlotInfo.Firmware}
		} else {
			member.ErrorCode, member.ErrorMessage = &m.ErrorCode, &m.ErrorMessage
		}
		res.Members[i] = member
	}
	return res
}

type (
	linkedCertificate struct {
		ID          uuid.UUID `json:"id"`
		CommonName  string    `json:"commonName"`
		Status      string    `json:"status"`
		NotAfter    time.Time `json:"notAfter"`
		HsmKeyLabel *string   `json:"hsmKeyLabel"`
		CreatedAt   time.Time `json:"createdAt"`
	}
	linkedCertificateAuthority struct {
		ID          uuid.UUID `json:"id"`
		Name        string    `json:"name"`
		CommonName  *string   `json:"commonName"`
		Status      string    `json:"status"`
		Type        string    `json:"type"`
		HsmKeyLabel *string   `json:"hsmKeyLabel"`
		CreatedAt   time.Time `json:"createdAt"`
	}
	linkedResourcesRes struct {
		Certificates           []linkedCertificate          `json:"certificates"`
		CertificateAuthorities []linkedCertificateAuthority `json:"certificateAuthorities"`
		TotalCount             int                          `json:"totalCount"`
	}
)

func toLinkedResourcesRes(linked *models.LinkedResources) *linkedResourcesRes {
	res := &linkedResourcesRes{
		Certificates:           make([]linkedCertificate, len(linked.Certificates)),
		CertificateAuthorities: make([]linkedCertificateAuthority, len(linked.CertificateAuthorities)),
		TotalCount:             linked.TotalCount,
	}
	for i, c := range linked.Certificates {
		res.Certificates[i] = linkedCertificate(c)
	}
	for i, ca := range linked.CertificateAuthorities {
		res.CertificateAuthorities[i] = linkedCertificateAuthority(ca)
	}
	return res
}

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// connectorName applies slugSchema({ min: 1, max: 32, field: "name" }).
func connectorName(name string) (string, error) {
	name = strings.TrimSpace(name)
	switch {
	case name == "":
		return "", errutil.Invalid("name field must be at least 1 lowercase character", "name")
	case utf8.RuneCountInString(name) > models.NameMaxLength:
		return "", errutil.Invalid("name field must be at most 32 lowercase characters", "name")
	case !slugPattern.MatchString(name):
		return "", errutil.Invalid("name field can only contain lowercase letters, numbers, and hyphens", "name")
	}
	return name, nil
}

func checkDescription(description *string) error {
	if description != nil && utf8.RuneCountInString(*description) > models.DescriptionMaxLength {
		return errutil.Invalid("String must contain at most 256 character(s)", "description")
	}
	return nil
}

const gatewayPickMessage = "Exactly one of gatewayId or gatewayPoolId must be set"

func checkLength(value string, limit int, path ...any) error {
	length := utf8.RuneCountInString(value)
	if length < 1 {
		return errutil.Invalid("String must contain at least 1 character(s)", path...)
	}
	if length > limit {
		return errutil.Invalid("String must contain at most "+strconv.Itoa(limit)+" character(s)", path...)
	}
	return nil
}

func checkCreateBody(req *createReq) error {
	if err := checkDescription(req.Body.Description); err != nil {
		return err
	}
	creds := req.Body.Credentials
	if err := checkLength(creds.SlotLabel, models.SlotLabelMaxLength, "credentials", "slotLabel"); err != nil {
		return err
	}
	if err := checkLength(creds.Pin, models.PinMaxLength, "credentials", "pin"); err != nil {
		return err
	}
	if creds.KeyNamePrefix != nil {
		if err := checkLength(*creds.KeyNamePrefix, models.KeyNamePrefixMaxLength, "credentials", "keyNamePrefix"); err != nil {
			return err
		}
	}
	if !models.CheckRoute(req.Body.GatewayID, req.Body.GatewayPoolID) {
		return errutil.Invalid(gatewayPickMessage, "gatewayId")
	}
	return nil
}

// updateInput validates the body and lists the fields it sets, in schema order, for the audit log.
func updateInput(req *updateReq) (service.UpdateInput, []string, error) {
	in := service.UpdateInput{ID: req.ConnectorID, Description: req.Body.Description, GatewayID: req.Body.GatewayID, GatewayPoolID: req.Body.GatewayPoolID}
	fieldsUpdated := []string{}
	if req.Body.Name != nil {
		name, err := connectorName(*req.Body.Name)
		if err != nil {
			return in, nil, err
		}
		in.Name = &name
		fieldsUpdated = append(fieldsUpdated, "name")
	}
	if err := checkDescription(req.Body.Description); err != nil {
		return in, nil, err
	}
	if req.Body.Description != nil {
		fieldsUpdated = append(fieldsUpdated, "description")
	}
	if req.Body.GatewayID != nil {
		fieldsUpdated = append(fieldsUpdated, "gatewayId")
	}
	if req.Body.GatewayPoolID != nil {
		fieldsUpdated = append(fieldsUpdated, "gatewayPoolId")
	}
	if req.Body.GatewayID != nil && req.Body.GatewayPoolID != nil {
		return in, nil, errutil.Invalid(gatewayPickMessage, "gatewayId")
	}
	if creds := req.Body.Credentials; creds != nil {
		limits := []struct {
			value *string
			limit int
			field string
		}{
			{creds.SlotLabel, models.SlotLabelMaxLength, "slotLabel"},
			{creds.Pin, models.PinMaxLength, "pin"},
			{creds.KeyNamePrefix, models.KeyNamePrefixMaxLength, "keyNamePrefix"},
		}
		for _, l := range limits {
			if l.value == nil {
				continue
			}
			if err := checkLength(*l.value, l.limit, "credentials", l.field); err != nil {
				return in, nil, err
			}
		}
		in.Credentials = &models.CredentialsPatch{SlotLabel: creds.SlotLabel, Pin: creds.Pin, KeyNamePrefix: creds.KeyNamePrefix}
		fieldsUpdated = append(fieldsUpdated, "credentials")
	}
	return in, fieldsUpdated, nil
}
