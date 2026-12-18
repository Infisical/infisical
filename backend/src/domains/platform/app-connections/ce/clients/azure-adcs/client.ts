import { NtlmClient } from "axios-ntlm";
import https from "https";
import RE2 from "re2";

/* eslint-disable no-case-declarations, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-var-requires, no-await-in-loop, no-continue */
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { getConfig } from "@app/lib/config/env";
import { isBadRequestError } from "@app/lib/errors/guards";
import { blockLocalAndPrivateIpAddresses, buildSsrfSafeAgent } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { AzureADCSConnectionMethod } from "../../models/providers/azure-adcs/azure-adcs-connection-enums";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { describeAdcsValidationFailure, throwAdcsNetworkError } from "./errors";

// Type definitions for axios-ntlm
interface AxiosNtlmConfig {
  ntlm: {
    domain: string;
    username: string;
    password: string;
  };
  httpsAgent?: https.Agent;
  url: string;
  method?: string;
  data?: string;
  headers?: Record<string, string>;
}

interface AxiosNtlmResponse {
  status: number;
  data: string;
  headers: unknown;
}

// Types for credential parsing
interface ParsedCredentials {
  domain: string;
  username: string;
  fullUsername: string; // domain\username format
}

type TAzureAdcsCredentials = {
  username: string;
  password: string;
  adcsUrl: string;
  sslRejectUnauthorized?: boolean;
  sslCertificate?: string;
};

// Pattern to extract <option value="..."> from ADCS certrqxt.asp template selection page
const RE_OPTION_VALUE = new RE2('<option\\s+value="([^"]+)"', "gi");

export const azureAdcsConnectionOption = () => ({
  name: "Azure ADCS" as const,
  app: AppConnectionProvider.AzureADCS as const,
  methods: [AzureADCSConnectionMethod.UsernamePassword] as [AzureADCSConnectionMethod.UsernamePassword]
});

export const revealAzureAdcsCredentials = async (
  connectionId: string,
  connectionAccessService: TRefreshedCredentialsWriter
) => {
  const appConnection = await connectionAccessService.reveal(connectionId);

  if (!appConnection) {
    throw new EntityNotFoundError({ message: `Connection with ID '${connectionId}' not found` });
  }

  if (appConnection.app !== AppConnectionProvider.AzureADCS) {
    throw new RuleViolationError({ message: `Connection with ID '${connectionId}' is not an Azure ADCS connection` });
  }

  switch (appConnection.method as string) {
    case AzureADCSConnectionMethod.UsernamePassword:
      const credentials = appConnection.credentials as {
        username: string;
        password: string;
        adcsUrl: string;
        sslRejectUnauthorized?: boolean;
        sslCertificate?: string;
      };

      return {
        username: credentials.username,
        password: credentials.password,
        adcsUrl: credentials.adcsUrl,
        sslRejectUnauthorized: credentials.sslRejectUnauthorized ?? true,
        sslCertificate: credentials.sslCertificate
      };

    default:
      throw new RuleViolationError({
        message: `Unsupported Azure ADCS connection method: ${appConnection.method}`
      });
  }
};

export class AzureAdcsClient {
  readonly baseUrl: string;

  readonly credentials: ParsedCredentials;

  constructor(private readonly connectionCredentials: TAzureAdcsCredentials) {
    this.credentials = AzureAdcsClient.parseCredentials(connectionCredentials.username);
    this.baseUrl = AzureAdcsClient.normalizeAdcsUrl(connectionCredentials.adcsUrl);
  }

  private get sslRejectUnauthorized() {
    return this.connectionCredentials.sslRejectUnauthorized ?? true;
  }

  async get(endpoint: string, additionalHeaders: Record<string, string> = {}) {
    const httpsAgent = await AzureAdcsClient.createHttpsAgent(
      `${this.baseUrl}${endpoint}`,
      this.sslRejectUnauthorized,
      this.connectionCredentials.sslCertificate
    );

    return AzureAdcsClient.axiosNtlmRequest({
      url: `${this.baseUrl}${endpoint}`,
      method: "GET",
      httpsAgent,
      headers: additionalHeaders,
      ntlm: {
        domain: this.credentials.domain,
        username: this.credentials.username,
        password: this.connectionCredentials.password
      }
    });
  }

  async post(endpoint: string, body: string, additionalHeaders: Record<string, string> = {}) {
    const httpsAgent = await AzureAdcsClient.createHttpsAgent(
      `${this.baseUrl}${endpoint}`,
      this.sslRejectUnauthorized,
      this.connectionCredentials.sslCertificate
    );

    return AzureAdcsClient.axiosNtlmRequest({
      url: `${this.baseUrl}${endpoint}`,
      method: "POST",
      httpsAgent,
      data: body,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        ...additionalHeaders
      },
      ntlm: {
        domain: this.credentials.domain,
        username: this.credentials.username,
        password: this.connectionCredentials.password
      }
    });
  }

  async listTemplates(): Promise<string[]> {
    const response = await this.get("/certsrv/certrqxt.asp");
    const html: string = response.data;

    const templates = new Set<string>();
    let match = RE_OPTION_VALUE.exec(html);
    while (match) {
      const optionValue = match[1];
      // Template name is the second semicolon-delimited field
      const parts = optionValue.split(";");
      if (parts.length >= 2 && parts[1]) {
        templates.add(parts[1]);
      }
      match = RE_OPTION_VALUE.exec(html);
    }

    return [...templates];
  }

  /** Static because building the client parses the credentials, and a parse failure must be reported like any other. */
  static async validateCredentials(credentials: TAzureAdcsCredentials) {
    try {
      const client = new AzureAdcsClient(credentials);

      // Validate URL to prevent DNS manipulation attacks and SSRF
      await blockLocalAndPrivateIpAddresses(client.baseUrl);

      // Test the connection using NTLM
      await AzureAdcsClient.testAdcsConnection(
        client.credentials,
        credentials.password,
        client.baseUrl,
        credentials.sslRejectUnauthorized ?? true,
        credentials.sslCertificate
      );

      // If we get here, authentication was successful
      return {
        username: credentials.username,
        password: credentials.password,
        adcsUrl: credentials.adcsUrl,
        sslRejectUnauthorized: credentials.sslRejectUnauthorized ?? true,
        sslCertificate: credentials.sslCertificate
      };
    } catch (error) {
      if (isBadRequestError(error)) {
        throw error;
      }

      // Handle unexpected errors
      const errorMessage = describeAdcsValidationFailure(error);

      throw new RuleViolationError({
        message: `Failed to validate Azure ADCS connection: ${errorMessage} Details: ${
          error instanceof Error ? error.message : "Unknown error"
        }`
      });
    }
  }

  // Helper function to parse and normalize credentials for Windows authentication
  private static parseCredentials(inputUsername: string): ParsedCredentials {
    // Ensure inputUsername is a string
    if (typeof inputUsername !== "string" || !inputUsername.trim()) {
      throw new RuleViolationError({
        message: "Username must be a non-empty string"
      });
    }

    let domain = "";
    let username = "";
    let fullUsername = "";

    if (inputUsername.includes("\\")) {
      // Already in domain\username format
      const parts = inputUsername.split("\\");
      if (parts.length === 2) {
        [domain, username] = parts;
        fullUsername = inputUsername;
      } else {
        throw new RuleViolationError({
          message: "Invalid domain\\username format. Expected format: DOMAIN\\username"
        });
      }
    } else if (inputUsername.includes("@")) {
      // UPN format: user@domain.com
      const [user, domainPart] = inputUsername.split("@");
      if (!user || !domainPart) {
        throw new RuleViolationError({
          message: "Invalid UPN format. Expected format: user@domain.com"
        });
      }

      username = user;
      // Extract NetBIOS name from FQDN
      domain = domainPart.split(".")[0].toUpperCase();
      fullUsername = `${domain}\\${username}`;
    } else {
      // Plain username - assume local account or current domain
      username = inputUsername;
      domain = "";
      fullUsername = inputUsername;
    }

    return { domain, username, fullUsername };
  }

  // Helper to normalize URL
  private static normalizeAdcsUrl(url: string): string {
    let normalizedUrl = url.trim();

    // Remove trailing slash
    normalizedUrl = normalizedUrl.replace(/\/$/, "");

    // Ensure HTTPS protocol
    if (normalizedUrl.startsWith("http://")) {
      normalizedUrl = normalizedUrl.replace("http://", "https://");
    } else if (!normalizedUrl.startsWith("https://")) {
      normalizedUrl = `https://${normalizedUrl}`;
    }

    return normalizedUrl;
  }

  // NTLM request wrapper
  private static async createHttpsAgent(url: string, sslRejectUnauthorized: boolean, sslCertificate?: string) {
    return (await buildSsrfSafeAgent(url, {
      rejectUnauthorized: sslRejectUnauthorized,
      keepAlive: true, // axios-ntlm needs keepAlive for NTLM handshake
      ca: sslCertificate ? [sslCertificate.trim()] : undefined,
      // Disable hostname verification as Microsoft servers by default use local IPs for certificates
      // which may not match the hostname used to connect
      checkServerIdentity: () => undefined
    })) as https.Agent;
  }

  private static async axiosNtlmRequest(config: AxiosNtlmConfig): Promise<AxiosNtlmResponse> {
    const method = config.method || "GET";

    const credentials = {
      username: config.ntlm.username,
      password: config.ntlm.password,
      domain: config.ntlm.domain || "",
      workstation: ""
    };

    const axiosConfig = {
      httpsAgent: config.httpsAgent,
      maxRedirects: 0,
      ...(getConfig().SAFE_REQUEST_FORCE_DIRECT_EGRESS && { proxy: false as const }),
      timeout: 60000
    };

    const client = NtlmClient(credentials, axiosConfig);

    const requestOptions: { url: string; method: string; data?: string; headers?: Record<string, string> } = {
      url: config.url,
      method
    };

    if (config.data) {
      requestOptions.data = config.data;
    }

    if (config.headers) {
      requestOptions.headers = config.headers;
    }

    const response = await client(requestOptions);

    return {
      status: response.status,
      data: response.data,
      headers: response.headers
    };
  }

  // Test ADCS connectivity and authentication using NTLM
  private static async testAdcsConnection(
    credentials: ParsedCredentials,
    password: string,
    baseUrl: string,
    sslRejectUnauthorized: boolean = true,
    sslCertificate?: string
  ): Promise<boolean> {
    // Test endpoints in order of preference
    const testEndpoints = [
      "/certsrv/certrqus.asp", // Certificate request status (most reliable)
      "/certsrv/certfnsh.asp", // Certificate finalization
      "/certsrv/default.asp", // Main ADCS page
      "/certsrv/" // Root certsrv
    ];

    for (const endpoint of testEndpoints) {
      try {
        const testUrl = `${baseUrl}${endpoint}`;

        const shouldRejectUnauthorized = sslRejectUnauthorized;

        const httpsAgent = await AzureAdcsClient.createHttpsAgent(testUrl, shouldRejectUnauthorized, sslCertificate);

        const response = await AzureAdcsClient.axiosNtlmRequest({
          url: testUrl,
          method: "GET",
          httpsAgent,
          ntlm: {
            domain: credentials.domain,
            username: credentials.username,
            password
          }
        });

        // Check if we got a successful response
        if (response.status === 200) {
          const responseText = response.data;

          // Verify this is actually an ADCS server by checking content
          const adcsIndicators = [
            "Microsoft Active Directory Certificate Services",
            "Certificate Services",
            "Request a certificate",
            "certsrv",
            "Certificate Template",
            "Web Enrollment"
          ];

          const isAdcsServer = adcsIndicators.some((indicator) =>
            responseText.toLowerCase().includes(indicator.toLowerCase())
          );

          if (isAdcsServer) {
            // Successfully authenticated and confirmed ADCS
            return true;
          }
        }

        if (response.status === 401) {
          throw new RuleViolationError({
            message: "Authentication failed. Please verify your credentials are correct."
          });
        }

        if (response.status === 403) {
          throw new RuleViolationError({
            message: "Access denied. Your account may not have permission to access ADCS web enrollment."
          });
        }
      } catch (error) {
        if (isBadRequestError(error)) {
          throw error;
        }

        // Handle network and connection errors
        if (error instanceof Error) {
          throwAdcsNetworkError(error);
        }

        // Continue to next endpoint for other errors
        continue;
      }
    }

    // If we get here, no endpoint worked
    throw new RuleViolationError({
      message: "Could not connect to ADCS server. Please verify the server URL and that Web Enrollment is enabled."
    });
  }
}
