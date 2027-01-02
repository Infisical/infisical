package auditlog

// External KMS events (create-kms, update-kms, delete-kms, get-kms).

const (
	EventTypeCreateKms EventType = "create-kms"
	EventTypeUpdateKms EventType = "update-kms"
	EventTypeDeleteKms EventType = "delete-kms"
	EventTypeGetKms    EventType = "get-kms"
)

type CreateKmsEventMetadata struct {
	KmsID       string  `json:"kmsId"`
	Provider    string  `json:"provider"`
	Name        string  `json:"name"`
	Description *string `json:"description,omitempty"`
}

func (CreateKmsEventMetadata) eventType() EventType { return EventTypeCreateKms }

type UpdateKmsEventMetadata struct {
	KmsID       string  `json:"kmsId"`
	Provider    string  `json:"provider"`
	Name        *string `json:"name,omitempty"`
	Description *string `json:"description,omitempty"`
}

func (UpdateKmsEventMetadata) eventType() EventType { return EventTypeUpdateKms }

type DeleteKmsEventMetadata struct {
	KmsID string `json:"kmsId"`
	Name  string `json:"name"`
}

func (DeleteKmsEventMetadata) eventType() EventType { return EventTypeDeleteKms }

type GetKmsEventMetadata struct {
	KmsID string `json:"kmsId"`
	Name  string `json:"name"`
}

func (GetKmsEventMetadata) eventType() EventType { return EventTypeGetKms }
