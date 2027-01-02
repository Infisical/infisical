package models

// IsServerAdmin tells whether the user administers this Infisical instance.
func (u *User) IsServerAdmin() bool { return u.rec.SuperAdmin != nil && *u.rec.SuperAdmin }

func (u *User) GrantServerAdmin() {
	granted := true
	u.rec.SuperAdmin = &granted
}

func (u *User) RevokeServerAdmin() {
	revoked := false
	u.rec.SuperAdmin = &revoked
}
