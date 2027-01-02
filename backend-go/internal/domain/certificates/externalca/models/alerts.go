package models

import (
	"encoding/json"
	"strings"

	"github.com/google/uuid"
)

// CAAlertResourceType is the alert resource type of Certificate Manager CA alerts.
const CAAlertResourceType = "cert-manager.certificate-authority"

// CAAlert is a CA alert and the CA IDs its condition names (condition.caIds), lowercased because stored IDs
// are not normalized.
type CAAlert struct {
	ID    uuid.UUID
	CAIDs []string
}

// RestoreCAAlert reads the CA IDs from a stored alert condition. A condition without a caIds list names no CA.
func RestoreCAAlert(id uuid.UUID, condition []byte) CAAlert {
	var parsed struct {
		CAIDs []any `json:"caIds"`
	}
	alert := CAAlert{ID: id}
	if json.Unmarshal(condition, &parsed) != nil {
		return alert
	}
	for _, v := range parsed.CAIDs {
		if s, ok := v.(string); ok {
			alert.CAIDs = append(alert.CAIDs, strings.ToLower(s))
		}
	}
	return alert
}

// CAAlertsNaming is the subset of alerts whose condition names the CA.
type CAAlertsNaming struct {
	caID   string
	alerts []CAAlert
}

// AlertsNaming picks the alerts naming caID.
func AlertsNaming(alerts []CAAlert, caID uuid.UUID) CAAlertsNaming {
	id := strings.ToLower(caID.String())
	out := CAAlertsNaming{caID: id}
	for _, a := range alerts {
		for _, named := range a.CAIDs {
			if named == id {
				out.alerts = append(out.alerts, a)
				break
			}
		}
	}
	return out
}

// OtherCAIDs are the well-formed CA IDs these alerts name besides the CA, to look up which still exist.
func (n CAAlertsNaming) OtherCAIDs() []uuid.UUID {
	seen := map[uuid.UUID]bool{}
	var out []uuid.UUID
	for _, a := range n.alerts {
		for _, named := range a.CAIDs {
			id, err := uuid.Parse(named)
			if named == n.caID || err != nil || seen[id] {
				continue
			}
			seen[id] = true
			out = append(out, id)
		}
	}
	return out
}

// LeftWithoutCA lists the alerts that name no live CA besides this one. Deleting the CA deletes them, since an
// empty list would widen them to every CA of the project; IDs of CAs deleted earlier do not count.
func (n CAAlertsNaming) LeftWithoutCA(live []uuid.UUID) []uuid.UUID {
	alive := map[string]bool{}
	for _, id := range live {
		alive[strings.ToLower(id.String())] = true
	}
	var out []uuid.UUID
	for _, a := range n.alerts {
		watchesAnother := false
		for _, named := range a.CAIDs {
			if named != n.caID && alive[named] {
				watchesAnother = true
				break
			}
		}
		if !watchesAnother {
			out = append(out, a.ID)
		}
	}
	return out
}
