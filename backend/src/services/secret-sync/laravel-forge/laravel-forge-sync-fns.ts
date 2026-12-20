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

// Index of the quote that closes a value, or -1. Inside double quotes a backslash escapes the next
// character, so \" and \\ never close the value.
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

// The escapes Laravel's parser (phpdotenv) decodes inside double quotes. \$ is left as written, because
// a bare $ there starts ${VAR} interpolation, so decoding it would change the value on the next write.
const DOUBLE_QUOTED_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  n: "\n",
  r: "\r",
  t: "\t",
  f: "\f",
  v: "\v"
};

const unescapeDoubleQuoted = (value: string) =>
  value.replace(/\\(["\\nrtfv])/g, (_, char: string) => DOUBLE_QUOTED_ESCAPES[char]);

// Newlines stay as line breaks, which Laravel reads inside double quotes. A carriage return is escaped
// because Laravel would read a raw one as a line break.
const escapeDoubleQuoted = (value: string) =>
  value.replace(/\\(?!\$)|"|\r/g, (match) => (match === "\r" ? "\\r" : `\\${match}`));

// raw is the variable's text as it appears in the file. It is written back unchanged while the value stays the same,
// because decoding and re-encoding a value cannot always reproduce what was written (\\${VAR} and \${VAR} decode alike).
type TForgeEnvEntry = LaravelForgeSecret & { raw?: string };

const parseEnv = (str: string) => {
  const lines = str.split("\n");
  const parsed: TForgeEnvEntry[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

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
        const firstLine = i;

        // The value may continue on the following lines until the closing quote is found. Each line is
        // scanned once on its own: a backslash at the end of a line escapes the joining newline, which
        // is never a quote, so no escape state carries over.
        // Read from the untrimmed line: trimming would drop spaces inside the quotes at the end of the first line
        const valueLines = [line.slice(line.indexOf(quoteChar, line.indexOf("=")) + 1)];
        let closingQuoteIndex = findClosingQuote(valueLines[0], quoteChar);
        i += 1;

        while (closingQuoteIndex === -1 && i < lines.length) {
          valueLines.push(lines[i]);
          closingQuoteIndex = findClosingQuote(lines[i], quoteChar);
          i += 1;
        }

        // An unterminated quote swallows the rest of the file, so there is no value to keep
        if (closingQuoteIndex !== -1) {
          const lastLine = valueLines.length - 1;
          valueLines[lastLine] = valueLines[lastLine].slice(0, closingQuoteIndex);
          const value = valueLines.join("\n");
          parsed.push({
            key,
            value: startsWithDoubleQuote ? unescapeDoubleQuoted(value) : value,
            raw: lines.slice(firstLine, i).join("\n")
          });
        }
      } else {
        // Unquoted value
        parsed.push({ key, value: valueRaw, raw: line });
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

      // Laravel only reads a value across lines when it is double quoted
      if (value.includes(`"`) && !value.includes(`'`) && !/[\r\n]/.test(value)) {
        return `${secret.key}='${value}'`;
      }

      // Neither quote style can hold a value with both kinds of quote unescaped, so it is double quoted
      if (/\s/.test(value) || value.includes(`'`) || value.includes(`"`)) {
        return `${secret.key}="${escapeDoubleQuoted(value)}"`;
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
      // Add the new secrets to the map, keeping the existing text of a variable whose value is unchanged
      if (updatedSecretsMap.get(key)?.value !== value) {
        updatedSecretsMap.set(key, { key, value });
      }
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
