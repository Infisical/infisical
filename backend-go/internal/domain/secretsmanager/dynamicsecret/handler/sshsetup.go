package handler

import (
	"net/http"
	"strings"
)

// sshCASetupScript is the script getSshDynamicSecretCaSetup serves: it makes sshd trust the CA.
func sshCASetupScript(caPublicKey string) string {
	return strings.Replace(sshCASetupTemplate, "{{CA_PUBLIC_KEY}}", caPublicKey, 1)
}

// sshCASetupRes is served as text/plain, not JSON.
type sshCASetupRes struct{ script string }

func (r *sshCASetupRes) Respond(w http.ResponseWriter, _ *http.Request) error {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, err := w.Write([]byte(r.script))
	return err
}

const sshCASetupTemplate = `#!/bin/bash
set -e

CA_PUBLIC_KEY="{{CA_PUBLIC_KEY}}"
CA_FILE="/etc/ssh/infisical_ca.pub"
SSHD_CONFIG="/etc/ssh/sshd_config"

echo "==> Infisical SSH CA Setup"
echo ""

if [ "$(id -u)" -ne 0 ]; then
    echo "Error: This script must be run as root (use sudo)"
    exit 1
fi

echo "==> Writing CA public key to ${CA_FILE}..."
echo "${CA_PUBLIC_KEY}" > "${CA_FILE}"
chmod 644 "${CA_FILE}"
echo "    Done."

if grep -q "^TrustedUserCAKeys" "${SSHD_CONFIG}"; then
    EXISTING_CA_FILE=$(grep "^TrustedUserCAKeys" "${SSHD_CONFIG}" | awk '{print $2}')
    if [ "${EXISTING_CA_FILE}" = "${CA_FILE}" ]; then
        echo "==> TrustedUserCAKeys already configured for ${CA_FILE}"
    else
        echo "Warning: TrustedUserCAKeys is already set to ${EXISTING_CA_FILE}"
        echo "         You may need to manually update sshd_config to use ${CA_FILE}"
        echo "         or combine multiple CA keys into a single file."
    fi
else
    echo "==> Adding TrustedUserCAKeys to ${SSHD_CONFIG}..."
    echo "" >> "${SSHD_CONFIG}"
    echo "# Infisical SSH CA - Added by setup script" >> "${SSHD_CONFIG}"
    echo "TrustedUserCAKeys ${CA_FILE}" >> "${SSHD_CONFIG}"
    echo "    Done."
fi

echo "==> Validating SSH configuration..."
if sshd -t; then
    echo "    Configuration is valid."
else
    echo "Error: SSH configuration is invalid. Please check ${SSHD_CONFIG}"
    exit 1
fi

echo "==> Restarting SSH service..."
if command -v systemctl &> /dev/null; then
    if systemctl cat sshd.service &>/dev/null; then
        systemctl restart sshd
    elif systemctl cat ssh.service &>/dev/null; then
        systemctl restart ssh
    else
        echo "Warning: Could not find SSH service. Please restart it manually."
    fi
elif command -v service &> /dev/null; then
    service sshd restart 2>/dev/null || service ssh restart
else
    echo "Warning: Could not detect init system. Please restart sshd manually."
fi
echo "    Done."

echo ""
echo "==> Setup complete!"
echo ""
echo "Your SSH server is now configured to trust certificates signed by the Infisical CA."
echo ""
`
