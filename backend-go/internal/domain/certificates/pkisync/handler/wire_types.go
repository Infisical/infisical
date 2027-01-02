package handler

import (
	"time"

	"github.com/infisical/api/internal/domain/certificates/pkisync/models"
)

type metadataFilter struct {
	Key   string  `json:"key"`
	Value *string `json:"value,omitempty"`
}

type filters struct {
	ProfileIDs          *[]string         `json:"profileIds,omitempty"`
	CertificateOrderIDs *[]string         `json:"certificateOrderIds,omitempty"`
	Metadata            *[]metadataFilter `json:"metadata,omitempty"`
}

type pkiSync struct {
	ID                     string         `json:"id"`
	Name                   string         `json:"name"`
	Description            *string        `json:"description"`
	Destination            string         `json:"destination"`
	IsAutoSyncEnabled      bool           `json:"isAutoSyncEnabled"`
	DestinationConfig      map[string]any `json:"destinationConfig"`
	SyncOptions            map[string]any `json:"syncOptions"`
	ProjectID              string         `json:"projectId"`
	ApplicationID          *string        `json:"applicationId"`
	SubscriberID           *string        `json:"subscriberId"`
	ConnectionID           string         `json:"connectionId"`
	CreatedAt              time.Time      `json:"createdAt"`
	UpdatedAt              time.Time      `json:"updatedAt"`
	SyncStatus             *string        `json:"syncStatus"`
	LastSyncJobID          *string        `json:"lastSyncJobId"`
	LastSyncMessage        *string        `json:"lastSyncMessage"`
	LastSyncedAt           *time.Time     `json:"lastSyncedAt"`
	LastHealthCheckRanAt   *time.Time     `json:"lastHealthCheckRanAt"`
	LastHealthCheckStatus  *string        `json:"lastHealthCheckStatus"`
	LastHealthCheckMessage *string        `json:"lastHealthCheckMessage"`
	ImportStatus           *string        `json:"importStatus"`
	LastImportJobID        *string        `json:"lastImportJobId"`
	LastImportMessage      *string        `json:"lastImportMessage"`
	LastImportedAt         *time.Time     `json:"lastImportedAt"`
	RemoveStatus           *string        `json:"removeStatus"`
	LastRemoveJobID        *string        `json:"lastRemoveJobId"`
	LastRemoveMessage      *string        `json:"lastRemoveMessage"`
	LastRemovedAt          *time.Time     `json:"lastRemovedAt"`
	AppConnectionName      string         `json:"appConnectionName"`
	AppConnectionApp       string         `json:"appConnectionApp"`
	Filters                *filters       `json:"filters"`
}

func idStrings[T interface{ String() string }](ids []T) *[]string {
	if ids == nil {
		return nil
	}
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		out = append(out, id.String())
	}
	return &out
}

func optionalString[T interface{ String() string }](v *T) *string {
	if v == nil {
		return nil
	}
	s := (*v).String()
	return &s
}

func toSync(s *models.Sync) pkiSync {
	out := pkiSync{
		ID: s.ID.String(), Name: s.Name, Description: s.Description, Destination: string(s.Destination),
		IsAutoSyncEnabled: s.IsAutoSyncEnabled, DestinationConfig: s.DestinationConfig, SyncOptions: s.SyncOptions,
		ProjectID: s.ProjectID, ApplicationID: optionalString(s.ApplicationID), SubscriberID: optionalString(s.SubscriberID),
		ConnectionID: s.ConnectionID.String(), CreatedAt: s.CreatedAt, UpdatedAt: s.UpdatedAt,
		SyncStatus: s.LastSync.Status, LastSyncJobID: s.LastSync.JobID, LastSyncMessage: s.LastSync.Message, LastSyncedAt: s.LastSync.At,
		LastHealthCheckRanAt: s.HealthCheck.RanAt, LastHealthCheckStatus: s.HealthCheck.Status, LastHealthCheckMessage: s.HealthCheck.Message,
		ImportStatus: s.LastImport.Status, LastImportJobID: s.LastImport.JobID, LastImportMessage: s.LastImport.Message, LastImportedAt: s.LastImport.At,
		RemoveStatus: s.LastRemove.Status, LastRemoveJobID: s.LastRemove.JobID, LastRemoveMessage: s.LastRemove.Message, LastRemovedAt: s.LastRemove.At,
		AppConnectionName: s.ConnectionName, AppConnectionApp: s.ConnectionApp,
	}
	if s.Filters != nil {
		f := &filters{ProfileIDs: idStrings(s.Filters.ProfileIDs), CertificateOrderIDs: idStrings(s.Filters.CertificateOrderIDs)}
		if s.Filters.Metadata != nil {
			list := make([]metadataFilter, 0, len(s.Filters.Metadata))
			for _, m := range s.Filters.Metadata {
				list = append(list, metadataFilter{Key: m.Key, Value: m.Value})
			}
			f.Metadata = &list
		}
		out.Filters = f
	}
	return out
}

type certificate struct {
	ID                      string         `json:"id"`
	PkiSyncID               string         `json:"pkiSyncId"`
	CertificateID           string         `json:"certificateId"`
	SyncStatus              string         `json:"syncStatus"`
	LastSyncMessage         *string        `json:"lastSyncMessage,omitempty"`
	LastSyncedAt            *time.Time     `json:"lastSyncedAt,omitempty"`
	CreatedAt               time.Time      `json:"createdAt"`
	UpdatedAt               time.Time      `json:"updatedAt"`
	CertificateSerialNumber *string        `json:"certificateSerialNumber,omitempty"`
	CertificateCommonName   *string        `json:"certificateCommonName,omitempty"`
	CertificateOrderID      *string        `json:"certificateOrderId,omitempty"`
	CertificateAltNames     *string        `json:"certificateAltNames,omitempty"`
	CertificateStatus       *string        `json:"certificateStatus,omitempty"`
	CertificateNotBefore    *time.Time     `json:"certificateNotBefore,omitempty"`
	CertificateNotAfter     *time.Time     `json:"certificateNotAfter,omitempty"`
	CertificateRenewBefore  *int           `json:"certificateRenewBeforeDays,omitempty"`
	CertificateRenewalError *string        `json:"certificateRenewalError,omitempty"`
	PkiSyncName             *string        `json:"pkiSyncName,omitempty"`
	PkiSyncDestination      *string        `json:"pkiSyncDestination,omitempty"`
	ExternalIdentifier      *string        `json:"externalIdentifier,omitempty"`
	SyncMetadata            map[string]any `json:"syncMetadata"`
}

// nonEmpty drops an empty string, which the TS list maps to an absent key.
func nonEmpty(s *string) *string {
	if s == nil || *s == "" {
		return nil
	}
	return s
}

func toCertificate(c models.SyncedCertificate) certificate {
	renewBefore := c.ActiveRenewBeforeDays()
	if renewBefore != nil && *renewBefore == 0 {
		renewBefore = nil
	}
	return certificate{
		ID: c.ID.String(), PkiSyncID: c.SyncID.String(), CertificateID: c.CertificateID.String(),
		SyncStatus: string(c.SyncStatus()), LastSyncMessage: nonEmpty(c.LastSyncMessage), LastSyncedAt: c.LastSyncedAt,
		CreatedAt: c.CreatedAt, UpdatedAt: c.UpdatedAt, CertificateSerialNumber: nonEmpty(c.SerialNumber),
		CertificateCommonName: nonEmpty(c.CommonName), CertificateOrderID: optionalString(c.OrderID),
		CertificateAltNames: nonEmpty(c.AltNames), CertificateStatus: nonEmpty(c.CertificateStatus),
		CertificateNotBefore: c.NotBefore, CertificateNotAfter: c.NotAfter, CertificateRenewBefore: renewBefore,
		CertificateRenewalError: nonEmpty(c.RenewalError), PkiSyncName: nonEmpty(c.SyncName),
		PkiSyncDestination: nonEmpty(c.SyncDestination), ExternalIdentifier: nonEmpty(c.ExternalIdentifier),
		SyncMetadata: c.Metadata,
	}
}

type option struct {
	Name                         string   `json:"name"`
	Connection                   string   `json:"connection"`
	AdditionalConnections        []string `json:"additionalConnections,omitempty"`
	Destination                  string   `json:"destination"`
	CanImportCertificates        bool     `json:"canImportCertificates"`
	CanRemoveCertificates        bool     `json:"canRemoveCertificates"`
	CanRunPostSyncCommand        bool     `json:"canRunPostSyncCommand"`
	CanRunHealthCheckCommand     bool     `json:"canRunHealthCheckCommand"`
	MaxCertificates              *int     `json:"maxCertificates,omitempty"`
	DefaultCertificateNameSchema *string  `json:"defaultCertificateNameSchema,omitempty"`
	ForbiddenCharacters          *string  `json:"forbiddenCharacters,omitempty"`
	AllowedCharacterPattern      *string  `json:"allowedCharacterPattern,omitempty"`
	MaxCertificateNameLength     *int     `json:"maxCertificateNameLength,omitempty"`
	MinCertificateNameLength     *int     `json:"minCertificateNameLength,omitempty"`
	UnsupportedExportFormats     []string `json:"unsupportedExportFormats,omitempty"`
}

func toOption(o models.Option) option {
	out := option{
		Name: o.Name, Connection: o.Connection, AdditionalConnections: o.AdditionalConnections, Destination: string(o.Destination),
		CanImportCertificates: o.CanImportCertificates, CanRemoveCertificates: o.CanRemoveCertificates,
		CanRunPostSyncCommand: o.CanRunPostSyncCommand, CanRunHealthCheckCommand: o.CanRunHealthCheckCommand,
		MaxCertificates: o.MaxCertificates, UnsupportedExportFormats: o.UnsupportedExportFormats,
	}
	if n := o.Naming; n != nil {
		out.DefaultCertificateNameSchema, out.ForbiddenCharacters, out.AllowedCharacterPattern = &n.DefaultSchema, &n.ForbiddenCharacters, &n.AllowedPattern
		out.MaxCertificateNameLength, out.MinCertificateNameLength = &n.MaxLength, &n.MinLength
	}
	return out
}
