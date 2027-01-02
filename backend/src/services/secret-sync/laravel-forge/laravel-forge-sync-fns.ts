import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";
import { matchesSchema } from "@app/services/secret-sync/secret-sync-fns";
import { TSecretSyncPayload } from "@app/services/secret-sync/secret-sync-payload";
import { TSecretMap } from "@app/services/secret-sync/secret-sync-types";

import {
  LaravelForgeSecret,
  TGetLaravelForgeSecrets,
  TLaravelForgeSecrets,
  TLaravelForgeSyncWithCredentials
} from "./laravel-forge-sync-types";

const getLaravelForgeSecretsRaw = async ({ apiToken, orgSlug, serverId, siteId }: TGetLaravelForgeSecrets) => {
  const { data } = await request.get<TLaravelForgeSecrets>(
    `${IntegrationUrls.LARAVELFORGE_API_URL}/api/orgs/${orgSlug}/servers/${serverId}/sites/${siteId}/environment`,
    {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: "application/json",
        "Content-Type": "application/json"
      }
    }
  );

  return data.data.attributes.content;
};

// raw is the text of the variable in the file. Variables that are not synced are written back from it unchanged.
type TForgeEnvEntry = LaravelForgeSecret & { raw?: string };

const findClosingQuote = (str: string, quoteChar: string) => {
  for (let idx = 0; idx < str.length; idx += 1) {
    if (str[idx] === "\\" && quoteChar === '"') {
      idx += 1;
    } else if (str[idx] === quoteChar) {
      return idx;
    }
  }
  return -1;
};

const LARAVEL_ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", f: "\f", v: "\v" };

// A bare $ can start ${VAR} interpolation, so \$ is left as written
const unescapeDoubleQuoted = (value: string) =>
  value.replace(/\\(["\\nrtfv])/g, (_, char: string) => LARAVEL_ESCAPES[char] ?? char);

const escapeDoubleQuoted = (value: string) =>
  value.replace(/\\(?!\$)|"|\r/g, (match) => (match === "\r" ? "\\r" : `\\${match}`));

// Keeps the escapes Laravel decodes, so a private key stored on one line with \n still reads as separate lines.
// Laravel rejects any other backslash, or it would escape the closing quote.
const escapeInvalidBackslashes = (value: string) =>
  value.replace(/\\(["\\$nrtfv])?/g, (match, char?: string) => (char ? match : "\\\\"));

const readQuotedValue = (lines: string[], firstLine: number, quoteChar: string) => {
  // Read from the untrimmed line to keep spaces inside the quotes at the end of the first line
  const start = lines[firstLine].slice(lines[firstLine].indexOf(quoteChar, lines[firstLine].indexOf("=")) + 1);

  const readUntil = (findQuote: (line: string) => number) => {
    const valueLines: string[] = [];
    for (let lastLine = firstLine; lastLine < lines.length; lastLine += 1) {
      const line = lastLine === firstLine ? start : lines[lastLine];
      const quoteIndex = findQuote(line);
      if (quoteIndex !== -1) {
        valueLines.push(line.slice(0, quoteIndex));
        return { value: valueLines.join("\n"), rest: line.slice(quoteIndex + 1), lastLine };
      }
      valueLines.push(line);
    }
    return null;
  };

  const quoted = readUntil((line) => findClosingQuote(line, quoteChar));
  if (
    quoted &&
    /^\s*(?:#|$)/.test(quoted.rest) &&
    (quoteChar === "'" || escapeInvalidBackslashes(quoted.value) === quoted.value)
  ) {
    const hasEscapedQuote = quoteChar === '"' && quoted.value.includes('\\"');
    return { value: hasEscapedQuote ? unescapeDoubleQuoted(quoted.value) : quoted.value, lastLine: quoted.lastLine };
  }

  // Laravel can't read this value. Earlier syncs wrote some, like KEY="C:\my dir\", so end it at the first quote as they
  // did rather than lose the variables below it.
  return readUntil((line) => line.indexOf(quoteChar)) ?? { value: start.trimEnd(), lastLine: firstLine };
};

const parseEnv = (str: string) => {
  const lines = str.split("\n");
  const parsed: TForgeEnvEntry[] = [];

  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();

    // Skip empty lines and comments
    if (trimmed === "" || trimmed.startsWith("#")) {
      i += 1;
      // eslint-disable-next-line no-continue
      continue;
    }

    if (trimmed.includes("=")) {
      const equalIndex = trimmed.indexOf("=");
      const key = trimmed.substring(0, equalIndex).trim();
      const valueRaw = trimmed.substring(equalIndex + 1).trim();

      // Check if value starts with a quote
      const startsWithDoubleQuote = valueRaw.startsWith('"');
      const startsWithSingleQuote = valueRaw.startsWith("'");

      if (startsWithDoubleQuote || startsWithSingleQuote) {
        const quoteChar = startsWithDoubleQuote ? '"' : "'";
        const { value, lastLine } = readQuotedValue(lines, i, quoteChar);
        parsed.push({ key, value, raw: lines.slice(i, lastLine + 1).join("\n") });
        i = lastLine + 1;
      } else {
        // Unquoted value
        parsed.push({ key, value: valueRaw, raw: lines[i] });
        i += 1;
      }
    } else {
      i += 1;
    }
  }

  return parsed;
};

const getLaravelForgeSecrets = async (secretSync: TLaravelForgeSyncWithCredentials): Promise<TForgeEnvEntry[]> => {
  const {
    connection,
    destinationConfig: { orgSlug, serverId, siteId }
  } = secretSync;

  const { apiToken } = connection.credentials;

  const secrets = await getLaravelForgeSecretsRaw({ apiToken, orgSlug, serverId, siteId });

  const parsedSecrets = parseEnv(secrets);

  return parsedSecrets;
};

const buildEnvString = (secrets: TForgeEnvEntry[]) => {
  if (secrets.length === 0) {
    return "# .env";
  }

  return secrets
    .map((secret) => {
      const { value, raw } = secret;

      if (raw !== undefined) {
        return raw;
      }

      if (value.includes(`"`)) {
        // Single quotes can't hold a single quote or a line break
        return /['\r\n]/.test(value) ? `${secret.key}="${escapeDoubleQuoted(value)}"` : `${secret.key}='${value}'`;
      }

      if (/[ \t\r\n]/.test(value) || value.includes(`'`)) {
        return `${secret.key}="${escapeInvalidBackslashes(value)}"`;
      }
      return `${secret.key}=${value}`;
    })
    .join("\n");
};

const updateLaravelForgeSecrets = async (secretSync: TLaravelForgeSyncWithCredentials, envString: string) => {
  const {
    connection,
    destinationConfig: { orgSlug, serverId, siteId }
  } = secretSync;

  const { apiToken } = connection.credentials;

  await request.put(
    `${IntegrationUrls.LARAVELFORGE_API_URL}/api/orgs/${orgSlug}/servers/${serverId}/sites/${siteId}/environment`,
    {
      environment: envString
    },

    {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: "application/json",
        "Content-Type": "application/json"
      }
    }
  );
};

export const LaravelForgeSyncFns = {
  async syncSecrets(secretSync: TLaravelForgeSyncWithCredentials, payload: TSecretSyncPayload) {
    const secretMap = payload.flatten();
    const {
      environment,
      syncOptions: { disableSecretDeletion, keySchema }
    } = secretSync;

    const secrets = await getLaravelForgeSecrets(secretSync);

    // Create a map of the existing secrets
    const updatedSecretsMap = new Map(secrets.map((secret) => [secret.key, secret]));

    for (const [key, { value }] of Object.entries(secretMap)) {
      // Add the new secrets to the map
      updatedSecretsMap.set(key, { key, value });
    }

    if (!disableSecretDeletion) {
      secrets.forEach((secret) => {
        if (!matchesSchema(secret.key, environment?.slug || "", keySchema)) return;

        if (!secretMap[secret.key]) {
          updatedSecretsMap.delete(secret.key);
        }
      });
    }

    const envString = buildEnvString(Array.from(updatedSecretsMap.values()));

    await updateLaravelForgeSecrets(secretSync, envString);
  },

  async getSecrets(secretSync: TLaravelForgeSyncWithCredentials): Promise<TSecretMap> {
    const secrets = await getLaravelForgeSecrets(secretSync);
    return Object.fromEntries(secrets.map((secret) => [secret.key, { value: secret.value }]));
  },

  async removeSecrets(secretSync: TLaravelForgeSyncWithCredentials, payload: TSecretSyncPayload) {
    const secretMap = payload.flatten();
    const existingSecrets = await getLaravelForgeSecrets(secretSync);

    const newSecrets = existingSecrets.filter((secret) => !Object.hasOwn(secretMap, secret.key));

    if (newSecrets.length === existingSecrets.length) {
      return;
    }

    const envString = buildEnvString(newSecrets);

    await updateLaravelForgeSecrets(secretSync, envString);
  }
};
