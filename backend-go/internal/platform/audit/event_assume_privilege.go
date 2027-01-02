package auditlog

const (
	EventTypeProjectAssumePrivilegeSessionStart EventType = "project-assume-privileges-session-start"
	EventTypeProjectAssumePrivilegeSessionEnd   EventType = "project-assume-privileges-session-end"
)

type ProjectAssumePrivilegeSessionStartEventMetadata struct {
	ProjectID       string `json:"projectId"`
	RequesterID     string `json:"requesterId"`
	RequesterEmail  string `json:"requesterEmail"`
	TargetActorType string `json:"targetActorType"`
	TargetActorID   string `json:"targetActorId"`
	Duration        string `json:"duration"`
}

func (ProjectAssumePrivilegeSessionStartEventMetadata) eventType() EventType {
	return EventTypeProjectAssumePrivilegeSessionStart
}

type ProjectAssumePrivilegeSessionEndEventMetadata struct {
	ProjectID       string `json:"projectId"`
	RequesterID     string `json:"requesterId"`
	RequesterEmail  string `json:"requesterEmail"`
	TargetActorType string `json:"targetActorType"`
	TargetActorID   string `json:"targetActorId"`
}

func (ProjectAssumePrivilegeSessionEndEventMetadata) eventType() EventType {
	return EventTypeProjectAssumePrivilegeSessionEnd
}
