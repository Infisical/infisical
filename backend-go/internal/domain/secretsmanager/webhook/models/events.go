package models

import "encoding/json"

// Scope is where a delivered event happened. ProjectName is filled from the project when the emitter
// leaves it empty; SecretPath is nil when the emitter has none, and then the general body omits it.
type Scope struct {
	ProjectID       string
	ProjectName     string
	Environment     string
	EnvironmentName string
	SecretPath      *string
}

// Notification is an event other domains hand to the webhook service for delivery.
type Notification interface {
	Event() Event
	Where() Scope
	WithProjectName(name string) Notification
	// Body is the delivery body in the shape a provider of type t accepts.
	Body(t Type) any
	// AuditPayload is the webhook-triggered audit log payload for a webhook of type t.
	AuditPayload(t Type) map[string]any
}

func valueOr(p *string, fallback string) string {
	if p == nil {
		return fallback
	}
	return *p
}

func yesNo(b bool) string {
	if b {
		return "Yes"
	}
	return "No"
}

// auditPayload flattens the event's general fields with the webhook type, as the TS `{ type, ...payload }` does.
func auditPayload(t Type, fields any) map[string]any {
	raw, err := json.Marshal(fields)
	out := map[string]any{}
	if err == nil {
		_ = json.Unmarshal(raw, &out)
	}
	out["type"] = string(t)
	return out
}

type SecretModified struct {
	Scope
	ChangedBy          *string
	ChangedByActorType *string
}

func (e SecretModified) Event() Event { return EventSecretModified }
func (e SecretModified) Where() Scope { return e.Scope }
func (e SecretModified) WithProjectName(name string) Notification {
	e.ProjectName = name
	return e
}

type secretModifiedProject struct {
	WorkspaceID        string  `json:"workspaceId"`
	ProjectID          string  `json:"projectId"`
	ProjectName        string  `json:"projectName"`
	Environment        string  `json:"environment"`
	EnvironmentName    string  `json:"environmentName"`
	SecretPath         *string `json:"secretPath,omitempty"`
	ChangedBy          *string `json:"changedBy,omitempty"`
	ChangedByActorType *string `json:"changedByActorType,omitempty"`
}

type generalBody[P any] struct {
	Event   Event `json:"event"`
	Project P     `json:"project"`
}

func (e SecretModified) Body(t Type) any {
	const text = "A secret value has been added or modified."
	actorType := valueOr(e.ChangedByActorType, "Unknown Actor Type")
	switch t {
	case TypeSlack:
		return slackMessage(text, []slackField{
			{Title: "Project", Value: e.ProjectName}, {Title: "Environment", Value: e.Environment},
			{Title: "Environment Name", Value: e.EnvironmentName}, {Title: "Secret Path", Value: valueOr(e.SecretPath, "")},
			{Title: "Modified By", Value: valueOr(e.ChangedBy, "")}, {Title: "Modified By Actor Type", Value: actorType},
		})
	case TypeMicrosoftTeams:
		return teamsMessage(text, []teamsFact{
			{Title: "Project", Value: e.ProjectName}, {Title: "Environment", Value: e.Environment},
			{Title: "Environment Name", Value: e.EnvironmentName}, {Title: "Secret Path", Value: valueOr(e.SecretPath, "")},
			{Title: "Modified By", Value: valueOr(e.ChangedBy, "")}, {Title: "Actor Type", Value: actorType},
		})
	case TypeGeneral:
	}
	return generalBody[secretModifiedProject]{Event: EventSecretModified, Project: e.general()}
}

func (e SecretModified) general() secretModifiedProject {
	return secretModifiedProject{
		WorkspaceID: e.ProjectID, ProjectID: e.ProjectID, ProjectName: e.ProjectName, Environment: e.Environment,
		EnvironmentName: e.EnvironmentName, SecretPath: e.SecretPath, ChangedBy: e.ChangedBy, ChangedByActorType: e.ChangedByActorType,
	}
}

func (e SecretModified) AuditPayload(t Type) map[string]any {
	p := e.general()
	return auditPayload(t, struct {
		ProjectID          string  `json:"projectId"`
		ProjectName        string  `json:"projectName"`
		Environment        string  `json:"environment"`
		EnvironmentName    string  `json:"environmentName"`
		SecretPath         *string `json:"secretPath,omitempty"`
		ChangedBy          *string `json:"changedBy,omitempty"`
		ChangedByActorType *string `json:"changedByActorType,omitempty"`
	}{p.ProjectID, p.ProjectName, p.Environment, p.EnvironmentName, p.SecretPath, p.ChangedBy, p.ChangedByActorType})
}

type SecretRotationFailed struct {
	Scope
	RotationName      *string
	ErrorMessage      *string
	TriggeredManually *bool
}

func (e SecretRotationFailed) Event() Event { return EventSecretRotationFailed }
func (e SecretRotationFailed) Where() Scope { return e.Scope }
func (e SecretRotationFailed) WithProjectName(name string) Notification {
	e.ProjectName = name
	return e
}

type rotationFailedProject struct {
	ProjectID         string  `json:"projectId"`
	ProjectName       string  `json:"projectName"`
	Environment       string  `json:"environment"`
	EnvironmentName   string  `json:"environmentName"`
	SecretPath        *string `json:"secretPath,omitempty"`
	RotationName      *string `json:"rotationName,omitempty"`
	ErrorMessage      *string `json:"errorMessage,omitempty"`
	TriggeredManually *bool   `json:"triggeredManually,omitempty"`
}

type rotationTeamsAttachment struct {
	ContentType string    `json:"contentType"`
	ContentURL  *string   `json:"contentUrl"`
	Content     teamsCard `json:"content"`
}

func (e SecretRotationFailed) Body(t Type) any {
	const text = "A secret rotation has failed."
	manually := yesNo(e.TriggeredManually != nil && *e.TriggeredManually)
	switch t {
	case TypeSlack:
		return slackMessage(text, []slackField{
			{Title: "Rotation Name", Value: valueOr(e.RotationName, "")}, {Title: "Project", Value: e.ProjectName},
			{Title: "Environment", Value: e.Environment}, {Title: "Environment Name", Value: e.EnvironmentName},
			{Title: "Secret Path", Value: valueOr(e.SecretPath, "")}, {Title: "Error Message", Value: valueOr(e.ErrorMessage, "")},
			{Title: "Triggered Manually", Value: manually},
		})
	case TypeMicrosoftTeams:
		card := teamsMessage(text, []teamsFact{
			{Title: "Rotation Name", Value: valueOr(e.RotationName, "")}, {Title: "Project", Value: e.ProjectName},
			{Title: "Environment", Value: e.Environment}, {Title: "Environment Name", Value: e.EnvironmentName},
			{Title: "Secret Path", Value: valueOr(e.SecretPath, "")}, {Title: "Error Message", Value: valueOr(e.ErrorMessage, "")},
			{Title: "Triggered Manually", Value: manually},
		}).Attachments[0]
		return struct {
			Type        string                    `json:"type"`
			Attachments []rotationTeamsAttachment `json:"attachments"`
		}{"message", []rotationTeamsAttachment{{ContentType: card.ContentType, Content: card.Content}}}
	case TypeGeneral:
	}
	return generalBody[rotationFailedProject]{Event: EventSecretRotationFailed, Project: e.general()}
}

func (e SecretRotationFailed) general() rotationFailedProject {
	return rotationFailedProject{
		ProjectID: e.ProjectID, ProjectName: e.ProjectName, Environment: e.Environment, EnvironmentName: e.EnvironmentName,
		SecretPath: e.SecretPath, RotationName: e.RotationName, ErrorMessage: e.ErrorMessage, TriggeredManually: e.TriggeredManually,
	}
}

func (e SecretRotationFailed) AuditPayload(t Type) map[string]any {
	return auditPayload(t, e.general())
}

// HoneyTokenDetail is a provider-specific field shown by Slack and Teams only.
type HoneyTokenDetail struct {
	Label string `json:"label"`
	Value string `json:"value"`
}

type HoneyTokenTriggered struct {
	Scope
	HoneyTokenName string
	HoneyTokenType string
	EventName      string
	SourceIP       *string
	AWSRegion      string
	Details        []HoneyTokenDetail
}

func (e HoneyTokenTriggered) Event() Event { return EventHoneyTokenTriggered }
func (e HoneyTokenTriggered) Where() Scope { return e.Scope }
func (e HoneyTokenTriggered) WithProjectName(name string) Notification {
	e.ProjectName = name
	return e
}

type honeyTokenProject struct {
	ProjectID       string  `json:"projectId"`
	ProjectName     string  `json:"projectName"`
	Environment     string  `json:"environment"`
	EnvironmentName string  `json:"environmentName"`
	SecretPath      *string `json:"secretPath,omitempty"`
}

type honeyTokenInfo struct {
	Name      string `json:"name"`
	Type      string `json:"type"`
	EventName string `json:"eventName"`
	SourceIP  string `json:"sourceIp"`
	AWSRegion string `json:"awsRegion"`
}

func (e HoneyTokenTriggered) Body(t Type) any {
	const text = "A honey token has been triggered!"
	switch t {
	case TypeSlack:
		fields := []slackField{
			{Title: "Honey Token", Value: e.HoneyTokenName}, {Title: "Project", Value: e.ProjectName},
			{Title: "Environment", Value: e.Environment}, {Title: "Environment Name", Value: e.EnvironmentName},
			{Title: "Secret Path", Value: valueOr(e.SecretPath, "")}, {Title: "Action", Value: e.EventName},
		}
		for _, d := range e.Details {
			fields = append(fields, slackField{Title: d.Label, Value: d.Value})
		}
		body := slackMessage(text, fields)
		body.Attachments[0].Color = "#FF0000"
		return body
	case TypeMicrosoftTeams:
		facts := []teamsFact{
			{Title: "Honey Token", Value: e.HoneyTokenName}, {Title: "Project", Value: e.ProjectName},
			{Title: "Environment", Value: e.Environment}, {Title: "Environment Name", Value: e.EnvironmentName},
			{Title: "Secret Path", Value: valueOr(e.SecretPath, "")}, {Title: "Action", Value: e.EventName},
		}
		for _, d := range e.Details {
			facts = append(facts, teamsFact{Title: d.Label, Value: d.Value})
		}
		return teamsMessage(text, facts)
	case TypeGeneral:
	}
	return struct {
		Event      Event             `json:"event"`
		Project    honeyTokenProject `json:"project"`
		HoneyToken honeyTokenInfo    `json:"honeyToken"`
	}{
		Event: EventHoneyTokenTriggered,
		Project: honeyTokenProject{ProjectID: e.ProjectID, ProjectName: e.ProjectName, Environment: e.Environment,
			EnvironmentName: e.EnvironmentName, SecretPath: e.SecretPath},
		HoneyToken: honeyTokenInfo{Name: e.HoneyTokenName, Type: e.HoneyTokenType, EventName: e.EventName,
			SourceIP: valueOr(e.SourceIP, "Unknown"), AWSRegion: e.AWSRegion},
	}
}

func (e HoneyTokenTriggered) AuditPayload(t Type) map[string]any {
	return auditPayload(t, struct {
		HoneyTokenName  string             `json:"honeyTokenName"`
		HoneyTokenType  string             `json:"honeyTokenType"`
		ProjectName     string             `json:"projectName"`
		ProjectID       string             `json:"projectId"`
		Environment     string             `json:"environment"`
		EnvironmentName string             `json:"environmentName"`
		SecretPath      *string            `json:"secretPath,omitempty"`
		EventName       string             `json:"eventName"`
		SourceIP        *string            `json:"sourceIp,omitempty"`
		AWSRegion       string             `json:"awsRegion"`
		Details         []HoneyTokenDetail `json:"details,omitempty"`
	}{e.HoneyTokenName, e.HoneyTokenType, e.ProjectName, e.ProjectID, e.Environment, e.EnvironmentName,
		e.SecretPath, e.EventName, e.SourceIP, e.AWSRegion, e.Details})
}
