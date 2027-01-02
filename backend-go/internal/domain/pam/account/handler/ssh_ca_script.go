package handler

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

echo "==> Configuring the trusted CA file..."

# Reuse the host's existing TrustedUserCAKeys file if set (sshd honors only the first); else use our own.
CONFIGURE_SSHD=true
if grep -qE "^[[:space:]]*TrustedUserCAKeys[[:space:]]" "${SSHD_CONFIG}"; then
    EXISTING_CA_FILE=$(grep -E "^[[:space:]]*TrustedUserCAKeys[[:space:]]" "${SSHD_CONFIG}" | head -n1 | awk '{print $2}')
    if [ -n "${EXISTING_CA_FILE}" ]; then
        CA_FILE="${EXISTING_CA_FILE}"
        CONFIGURE_SSHD=false
        echo "    Adding to existing TrustedUserCAKeys file: ${CA_FILE}"
    fi
fi

# Ensure the file exists and is sshd-readable (public keys are not secret)
touch "${CA_FILE}"
chmod 644 "${CA_FILE}"

# Additive + idempotent: append only if not already trusted; never removes existing CAs
if grep -qxF "${CA_PUBLIC_KEY}" "${CA_FILE}"; then
    echo "    CA key already present in ${CA_FILE}"
else
    echo "${CA_PUBLIC_KEY}" >> "${CA_FILE}"
    echo "    Added Infisical CA key to ${CA_FILE}"
fi

if [ "${CONFIGURE_SSHD}" = "true" ]; then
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
