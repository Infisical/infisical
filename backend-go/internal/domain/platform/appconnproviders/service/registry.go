package service

import (
	"strings"

	"github.com/infisical/api/internal/domain/platform/appconnproviders/models"
	"github.com/infisical/api/internal/platform/errutil"
)

type Provider struct {
	App     models.App
	Methods string
}

func requireSupportedProvider(app models.App) error {
	switch app {
	case models.AppOnePass, models.AppHCVault, models.AppHeroku, models.AppLDAP,
		models.AppMongoDB, models.AppMsSql, models.AppMySql, models.AppNetlify,
		models.AppOpenAI, models.AppOracleDB, models.AppPostgres, models.AppRailway,
		models.AppRedis, models.AppRender, models.AppSSH, models.AppSupabase,
		models.AppTerraformCloud, models.AppVercel:
		return nil
	default:
		return errutil.BadRequest("%s is not supported in this version", app.Name())
	}
}

var Providers = []Provider{
	{models.AppHCVault, "access-token app-role"},
	{models.AppHasuraCloud, "access-token"},
	{models.AppHeroku, "auth-token oauth"},
	{models.AppHumanitec, "api-token"},
	{models.AppImperva, "api-key"},
	{models.AppIncidentIo, "api-key"},
	{models.AppJenkins, "api-token"},
	{models.AppJira, "api-token personal-access-token"},
	{models.AppKeeper, "api-key"},
	{models.AppKempLoadMaster, "basic-auth"},
	{models.AppKubernetes, "gateway-service-account service-account-token"},
	{models.AppLDAP, "simple-bind"},
	{models.AppLaravelForge, "api-token"},
	{models.AppLinear, "api-key"},
	{models.AppLiteLLM, "api-key"},
	{models.AppMicrosoftIntune, "client-secret"},
	{models.AppMongoDB, "username-and-password"},
	{models.AppMsSql, "username-and-password"},
	{models.AppMySql, "username-and-password"},
	{models.AppNetScaler, "basic-auth"},
	{models.AppNetlify, "access-token"},
	{models.AppNorthflank, "api-token"},
	{models.AppNutanixPrismCentral, "api-key basic-auth"},
	{models.AppOCI, "access-key"},
	{models.AppOVH, "certificate bearer-token"},
	{models.AppOctopusDeploy, "api-key"},
	{models.AppOkta, "api-token"},
	{models.AppOna, "personal-access-token"},
	{models.AppOnePass, "api-token"},
	{models.AppOpenAI, "api-key"},
	{models.AppOpenRouter, "api-key"},
	{models.AppOracleDB, "username-and-password"},
	{models.AppPaloAltoNetworks, "basic-auth"},
	{models.AppPortainer, "api-token"},
	{models.AppPostgres, "username-and-password"},
	{models.AppPowerDns, "api-key"},
	{models.AppQovery, "access-token"},
	{models.AppRailway, "account-token project-token team-token"},
	{models.AppRedfish, "basic-auth"},
	{models.AppRedis, "username-and-password"},
	{models.AppRender, "api-key"},
	{models.AppRfc2136, "tsig-key"},
	{models.AppRundeck, "api-token"},
	{models.AppS3Compatible, "access-key"},
	{models.AppSMB, "credentials"},
	{models.AppSSH, "password ssh-key"},
	{models.AppSalesforce, "client-credentials"},
	{models.AppSentinelOne, "api-token"},
	{models.AppServiceNow, "basic-auth"},
	{models.AppSnowflake, "username-and-token"},
	{models.AppSpacelift, "api-key-secret"},
	{models.AppStripe, "oauth"},
	{models.AppSupabase, "access-token"},
	{models.AppTeamCity, "access-token"},
	{models.AppTerraformCloud, "api-token"},
	{models.AppTravisCI, "api-token"},
	{models.AppTriggerDev, "api-key"},
	{models.AppUltraDNS, "username-password"},
	{models.AppVenafi, "api-key"},
	{models.AppVenafiTpp, "oauth"},
	{models.AppVercel, "api-token"},
	{models.AppWinRM, "username-password"},
	{models.AppWindmill, "access-token"},
	{models.AppZabbix, "api-token"},
	{models.AppZeroSSL, "api-key"},
}

func (p Provider) OperationName() string {
	switch p.App {
	case models.AppOnePass:
		return "OnePassword"
	case models.AppMsSql:
		return "MsSql"
	case models.AppMySql:
		return "MySql"
	case models.AppOracleDB:
		return "OracleDb"
	case models.AppMongoDB:
		return "MongoDb"
	case models.AppTravisCI:
		return "TravisCI"
	case models.AppServiceNow:
		return "ServiceNow"
	default:
		words := strings.Split(string(p.App), "-")
		for i, word := range words {
			words[i] = strings.ToUpper(word[:1]) + word[1:]
		}
		return strings.Join(words, "")
	}
}
