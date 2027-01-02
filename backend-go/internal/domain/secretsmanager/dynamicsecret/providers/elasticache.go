package providers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/elasticache"
	ectypes "github.com/aws/aws-sdk-go-v2/service/elasticache/types"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/template"
)

const (
	elastiCacheLegacyUserGroupID = "infisical-managed-group-elasticache"
	elastiCacheDisabledDefaultID = "infisical-disabled-default"
	elastiCacheUserGroupBusy     = "ElastiCache is still updating the user group for this cluster. Try creating the lease again in a minute."
	elastiCachePasswordCharset   = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~!*"
	elastiCacheUsernameCharset   = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-"
)

// AwsElastiCache leases ElastiCache (Redis OSS) RBAC users. Each cluster gets an Infisical-owned user group
// whose default user is disabled; leases are users added to that group.
type AwsElastiCache struct {
	HTTP *http.Client
}

type elastiCacheInputs struct {
	clusterName, accessKeyID, secretAccessKey, region string
	creationStatement, revocationStatement            string
}

type elastiCacheCreateUser struct {
	UserID       string   `json:"UserId"`
	UserName     string   `json:"UserName"`
	Engine       string   `json:"Engine"`
	Passwords    []string `json:"Passwords"`
	AccessString string   `json:"AccessString"`
}

func (u *elastiCacheCreateUser) validate() error {
	if strings.TrimSpace(u.UserID) == "" || strings.TrimSpace(u.UserName) == "" || strings.TrimSpace(u.AccessString) == "" {
		return errutil.Invalid("UserId, UserName and AccessString must contain at least 1 character(s)", "creationStatement")
	}
	if len(u.Passwords) != 1 || strings.TrimSpace(u.Passwords[0]) == "" {
		return errutil.Invalid("Passwords must contain exactly 1 element(s)", "creationStatement")
	}
	if u.Engine == "" {
		u.Engine = "redis"
	}
	return nil
}

func parseElastiCacheCreateUser(statement string) (*elastiCacheCreateUser, error) {
	var u elastiCacheCreateUser
	if err := json.Unmarshal([]byte(statement), &u); err != nil {
		return nil, errutil.Invalid("Creation statement must be valid JSON", "creationStatement")
	}
	return &u, u.validate()
}

func parseElastiCacheDeleteUser(statement string) (string, error) {
	var u struct {
		UserID string `json:"UserId"`
	}
	if err := json.Unmarshal([]byte(statement), &u); err != nil {
		return "", errutil.Invalid("Revocation statement must be valid JSON", "revocationStatement")
	}
	if strings.TrimSpace(u.UserID) == "" {
		return "", errutil.Invalid("String must contain at least 1 character(s)", "revocationStatement")
	}
	return strings.TrimSpace(u.UserID), nil
}

func parseElastiCacheInputs(in Inputs) (*elastiCacheInputs, error) {
	p := &elastiCacheInputs{region: strings.TrimSpace(str(in, "region")),
		creationStatement: strings.TrimSpace(str(in, "creationStatement")), revocationStatement: strings.TrimSpace(str(in, "revocationStatement"))}
	var err error
	if p.clusterName, err = requireStr(in, "clusterName"); err != nil {
		return nil, err
	}
	if p.accessKeyID, err = requireStr(in, "accessKeyId"); err != nil {
		return nil, err
	}
	if p.secretAccessKey, err = requireStr(in, "secretAccessKey"); err != nil {
		return nil, err
	}
	return p, nil
}

func (AwsElastiCache) ValidateInputs(_ context.Context, in Inputs, _ ValidateMeta) (Inputs, error) {
	p, err := parseElastiCacheInputs(in)
	if err != nil {
		return nil, err
	}
	if _, err := parseElastiCacheCreateUser(p.creationStatement); err != nil {
		return nil, err
	}
	if _, err := parseElastiCacheDeleteUser(p.revocationStatement); err != nil {
		return nil, err
	}
	if err := template.Validate("AWS ElastiCache creation", p.creationStatement, template.ValidateOptions{AllowedExpressions: allow("username", "password", "expiration")}); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	if err := template.Validate("AWS ElastiCache revoke", p.revocationStatement, template.ValidateOptions{AllowedExpressions: allow("username")}); err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	out := Inputs{}
	for k, v := range in {
		out[k] = v
	}
	for k, v := range map[string]any{
		"clusterName": p.clusterName, "accessKeyId": p.accessKeyID, "secretAccessKey": p.secretAccessKey, "region": p.region,
		"creationStatement": p.creationStatement, "revocationStatement": p.revocationStatement,
	} {
		out[k] = v
	}
	return out, nil
}

// elastiCacheUsers is one set of ElastiCache calls made with the dynamic secret's credentials.
type elastiCacheUsers struct {
	client *elasticache.Client
}

func (a AwsElastiCache) users(ctx context.Context, p *elastiCacheInputs) (*elastiCacheUsers, error) {
	cfg, err := awsconfig.LoadDefaultConfig(ctx, awsconfig.WithRegion(p.region), awsconfig.WithHTTPClient(a.HTTP),
		awsconfig.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(p.accessKeyID, p.secretAccessKey, "")))
	if err != nil {
		return nil, err
	}
	return &elastiCacheUsers{client: elasticache.NewFromConfig(cfg)}, nil
}

func elastiCacheClusterUserGroupID(clusterName string) string {
	sum := sha256.Sum256([]byte(strings.ToLower(clusterName)))
	return "infisical-" + hex.EncodeToString(sum[:])[:16]
}

func (u *elastiCacheUsers) userGroup(ctx context.Context, id string) (*ectypes.UserGroup, error) {
	res, err := u.client.DescribeUserGroups(ctx, &elasticache.DescribeUserGroupsInput{UserGroupId: aws.String(id)})
	var notFound *ectypes.UserGroupNotFoundFault
	if errors.As(err, &notFound) {
		return nil, nil
	}
	if err != nil || len(res.UserGroups) == 0 {
		return nil, err
	}
	return &res.UserGroups[0], nil
}

// attachedUserGroupIDs includes groups pending attachment and excludes groups pending removal.
func (u *elastiCacheUsers) attachedUserGroupIDs(ctx context.Context, clusterName string) ([]string, error) {
	res, err := u.client.DescribeReplicationGroups(ctx, &elasticache.DescribeReplicationGroupsInput{ReplicationGroupId: aws.String(clusterName)})
	if err != nil || len(res.ReplicationGroups) == 0 {
		return nil, err
	}
	group := res.ReplicationGroups[0]
	ids := slices.Clone(group.UserGroupIds)
	var removing []string
	if group.PendingModifiedValues != nil && group.PendingModifiedValues.UserGroups != nil {
		ids = append(ids, group.PendingModifiedValues.UserGroups.UserGroupIdsToAdd...)
		removing = group.PendingModifiedValues.UserGroups.UserGroupIdsToRemove
	}
	return slices.DeleteFunc(ids, func(id string) bool { return slices.Contains(removing, id) }), nil
}

func (u *elastiCacheUsers) ensureClusterUserGroup(ctx context.Context, clusterName string) error {
	groupID := elastiCacheClusterUserGroupID(clusterName)
	attached, err := u.attachedUserGroupIDs(ctx, clusterName)
	if err != nil {
		return err
	}
	if slices.Contains(attached, elastiCacheLegacyUserGroupID) {
		return nil
	}
	for _, id := range attached {
		if id != groupID {
			return errutil.BadRequest("The ElastiCache cluster already uses the user group '%s'. A cluster can use only one user group, and Infisical needs its own to issue leases. Remove that user group from the cluster, or use a different cluster.", id)
		}
	}
	existing, err := u.userGroup(ctx, groupID)
	if err != nil || existing != nil {
		return err
	}
	_, err = u.client.CreateUser(ctx, &elasticache.CreateUserInput{
		UserId: aws.String(elastiCacheDisabledDefaultID), UserName: aws.String("default"), Engine: aws.String("redis"),
		Passwords: []string{randomString("0123456789abcdef", 64)}, AccessString: aws.String("off -@all"),
	})
	var userExists *ectypes.UserAlreadyExistsFault
	if err != nil && !errors.As(err, &userExists) {
		return err
	}
	_, err = u.client.CreateUserGroup(ctx, &elasticache.CreateUserGroupInput{
		UserGroupId: aws.String(groupID), UserIds: []string{elastiCacheDisabledDefaultID}, Engine: aws.String("redis"),
	})
	var groupExists *ectypes.UserGroupAlreadyExistsFault
	if err != nil && !errors.As(err, &groupExists) {
		return err
	}
	return nil
}

func (u *elastiCacheUsers) createUser(ctx context.Context, user *elastiCacheCreateUser, clusterName string) error {
	attached, err := u.attachedUserGroupIDs(ctx, clusterName)
	if err != nil {
		return err
	}
	groupID := elastiCacheClusterUserGroupID(clusterName)
	if slices.Contains(attached, elastiCacheLegacyUserGroupID) {
		groupID = elastiCacheLegacyUserGroupID
	}
	isAttached := slices.Contains(attached, groupID)
	if !isAttached {
		group, err := u.userGroup(ctx, groupID)
		if err != nil {
			return err
		}
		if group == nil || aws.ToString(group.Status) != "active" {
			return errutil.BadRequest(elastiCacheUserGroupBusy)
		}
	}
	if _, err := u.client.CreateUser(ctx, &elasticache.CreateUserInput{
		UserId: aws.String(user.UserID), UserName: aws.String(user.UserName), Engine: aws.String(user.Engine),
		Passwords: user.Passwords, AccessString: aws.String(user.AccessString),
	}); err != nil {
		return err
	}
	_, err = u.client.ModifyUserGroup(ctx, &elasticache.ModifyUserGroupInput{UserGroupId: aws.String(groupID), UserIdsToAdd: []string{user.UserID}})
	if err == nil && !isAttached {
		_, err = u.client.ModifyReplicationGroup(ctx, &elasticache.ModifyReplicationGroupInput{
			ReplicationGroupId: aws.String(clusterName), UserGroupIdsToAdd: []string{groupID}, ApplyImmediately: aws.Bool(true),
		})
	}
	if err == nil {
		return nil
	}
	// The user is useless outside the group; a failed cleanup only leaves an unattached user behind.
	_, _ = u.client.DeleteUser(ctx, &elasticache.DeleteUserInput{UserId: aws.String(user.UserID)})
	var groupBusy *ectypes.InvalidUserGroupStateFault
	var clusterBusy *ectypes.InvalidReplicationGroupStateFault
	if errors.As(err, &groupBusy) || errors.As(err, &clusterBusy) {
		return errutil.BadRequest(elastiCacheUserGroupBusy)
	}
	return err
}

func (a AwsElastiCache) ValidateConnection(ctx context.Context, in Inputs, _ string) error {
	p, err := parseElastiCacheInputs(in)
	if err != nil {
		return err
	}
	users, err := a.users(ctx, p)
	if err == nil {
		_, err = users.client.DescribeReplicationGroups(ctx, &elasticache.DescribeReplicationGroupsInput{ReplicationGroupId: aws.String(p.clusterName)})
	}
	if err == nil {
		err = users.ensureClusterUserGroup(ctx, p.clusterName)
	}
	if err != nil {
		return connectFailed(errors.New(awsMessage(err)), p.accessKeyID, p.secretAccessKey, p.clusterName, p.region)
	}
	return nil
}

func (a AwsElastiCache) Create(ctx context.Context, req CreateRequest) (*Issued, error) {
	p, err := parseElastiCacheInputs(req.Inputs)
	if err != nil {
		return nil, err
	}
	if err := a.ValidateConnection(ctx, req.Inputs, req.ProjectID); err != nil {
		return nil, err
	}
	username, err := generateUsername(req, usernameOptions{Charset: elastiCacheUsernameCharset, Prefix: "inf-"})
	if err != nil {
		return nil, err
	}
	password := randomString(elastiCachePasswordCharset, 64)
	statement, err := template.Render(p.creationStatement, map[string]any{"username": username, "password": password, "expiration": isoTime(req.ExpireAt)}, template.Options{NoEscape: true})
	if err != nil {
		return nil, errutil.BadRequest("%s", err.Error())
	}
	user, err := parseElastiCacheCreateUser(statement)
	if err != nil {
		return nil, err
	}
	users, err := a.users(ctx, p)
	if err == nil {
		err = users.createUser(ctx, user, p.clusterName)
	}
	if err != nil {
		return nil, createFailed(errors.New(awsMessage(err)), username, password, p.accessKeyID, p.secretAccessKey, p.clusterName)
	}
	return &Issued{EntityID: username, Data: map[string]any{"DB_USERNAME": username, "DB_PASSWORD": password}}, nil
}

func (a AwsElastiCache) Revoke(ctx context.Context, req RevokeRequest) (string, error) {
	p, err := parseElastiCacheInputs(req.Inputs)
	if err != nil {
		return "", err
	}
	statement, err := template.Render(p.revocationStatement, map[string]any{"username": req.EntityID}, template.Options{NoEscape: true})
	if err != nil {
		return "", errutil.BadRequest("%s", err.Error())
	}
	userID, err := parseElastiCacheDeleteUser(statement)
	if err != nil {
		return "", err
	}
	users, err := a.users(ctx, p)
	if err == nil {
		_, err = users.client.DeleteUser(ctx, &elasticache.DeleteUserInput{UserId: aws.String(userID)})
	}
	if err != nil {
		return "", revokeFailed(errors.New(awsMessage(err)), req.EntityID, p.accessKeyID, p.secretAccessKey, p.clusterName)
	}
	return req.EntityID, nil
}

func (AwsElastiCache) Renew(_ context.Context, _ Inputs, entityID string, _ time.Time, _ string) (string, error) {
	return entityID, nil
}

func (AwsElastiCache) PersistedLeaseFields() []string { return nil }
