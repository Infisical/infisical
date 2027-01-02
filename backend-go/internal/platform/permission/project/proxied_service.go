package project

import "github.com/infisical/gocasl"

const SubProxiedServices = "proxied-services"

// ProxiedServiceSubject — "proxied-services"
type ProxiedServiceSubject struct {
	Environment string
	SecretPath  string
}

func (s ProxiedServiceSubject) SubjectType() string { return SubProxiedServices }
func (s ProxiedServiceSubject) GetField(f string) any {
	switch f {
	case "environment":
		return s.Environment
	case "secretPath":
		return s.SecretPath
	default:
		return nil
	}
}

// ProxiedService actions (ProjectPermissionProxiedServiceActions)
var (
	ProxiedServiceActionRead        = gocasl.DefineAction[ProxiedServiceSubject]("read")
	ProxiedServiceActionCreate      = gocasl.DefineAction[ProxiedServiceSubject]("create")
	ProxiedServiceActionEdit        = gocasl.DefineAction[ProxiedServiceSubject]("edit")
	ProxiedServiceActionDelete      = gocasl.DefineAction[ProxiedServiceSubject]("delete")
	ProxiedServiceActionProxy       = gocasl.DefineAction[ProxiedServiceSubject]("proxy")
	ProxiedServiceActionReportUsage = gocasl.DefineAction[ProxiedServiceSubject]("report-usage")
)
