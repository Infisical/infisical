package auditlog

// HSM connector events (create-, update-, delete- and test-hsm-connector).

const (
	EventTypeCreateHsmConnector EventType = "create-hsm-connector"
	EventTypeUpdateHsmConnector EventType = "update-hsm-connector"
	EventTypeDeleteHsmConnector EventType = "delete-hsm-connector"
	EventTypeTestHsmConnector   EventType = "test-hsm-connector"
)

type CreateHsmConnectorEventMetadata struct {
	ConnectorID   string  `json:"connectorId"`
	Name          string  `json:"name"`
	GatewayID     *string `json:"gatewayId"`
	GatewayPoolID *string `json:"gatewayPoolId"`
}

func (CreateHsmConnectorEventMetadata) eventType() EventType { return EventTypeCreateHsmConnector }

type UpdateHsmConnectorEventMetadata struct {
	ConnectorID   string   `json:"connectorId"`
	Name          string   `json:"name"`
	FieldsUpdated []string `json:"fieldsUpdated"`
}

func (UpdateHsmConnectorEventMetadata) eventType() EventType { return EventTypeUpdateHsmConnector }

type DeleteHsmConnectorEventMetadata struct {
	ConnectorID string `json:"connectorId"`
	Name        string `json:"name"`
}

func (DeleteHsmConnectorEventMetadata) eventType() EventType { return EventTypeDeleteHsmConnector }

type TestHsmConnectorEventMetadata struct {
	ConnectorID string `json:"connectorId"`
	Name        string `json:"name"`
	OK          bool   `json:"ok"`
	MemberCount int    `json:"memberCount"`
}

func (TestHsmConnectorEventMetadata) eventType() EventType { return EventTypeTestHsmConnector }
