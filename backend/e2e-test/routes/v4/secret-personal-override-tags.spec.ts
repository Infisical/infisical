import { SecretType } from "@app/db/schemas";

import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { request } from "../../testUtils/request";

const ENVIRONMENT = "dev";
const SECRET_PATH = "/";
const TAG_SLUG = "backend";

type TListedSecret = { secretKey: string; secretValue: string; type: SecretType };

describe("Tag-filtered secret list with personal overrides", () => {
  let projectId: string;
  let authToken: string;
  let tagId: string;
  let cleanup: () => Promise<void>;

  const createSecret = (key: string, value: string, type: SecretType, tagIds?: string[]) =>
    request(
      {
        method: "POST",
        url: `/api/v4/secrets/${key}`,
        headers: { authorization: `Bearer ${authToken}` },
        body: { projectId, environment: ENVIRONMENT, secretPath: SECRET_PATH, secretValue: value, type, tagIds }
      },
      (res) => expect(res.statusCode).toBe(200)
    );

  const listSecrets = (query: Record<string, string>) =>
    request(
      {
        method: "GET",
        url: "/api/v4/secrets",
        headers: { authorization: `Bearer ${authToken}` },
        query: { projectId, environment: ENVIRONMENT, secretPath: SECRET_PATH, ...query }
      },
      (res) => {
        expect(res.statusCode).toBe(200);
        return res.json<{ secrets: TListedSecret[] }>().secrets;
      }
    );

  beforeEach(async () => {
    ({ projectId, authToken, cleanup } = await createIsolatedOrgAndProject("override-tags"));
    tagId = await request(
      {
        method: "POST",
        url: `/api/v1/projects/${projectId}/tags`,
        headers: { authorization: `Bearer ${authToken}` },
        body: { slug: TAG_SLUG, color: "#ffffff" }
      },
      (res) => {
        expect(res.statusCode).toBe(200);
        return res.json<{ tag: { id: string } }>().tag.id;
      }
    );
  });

  afterEach(async () => {
    await cleanup();
  });

  test("returns the caller's override of a tagged secret when filtering by that tag", async () => {
    await createSecret("DB_URL", "shared", SecretType.Shared, [tagId]);
    await createSecret("DB_URL", "mine", SecretType.Personal);

    const secrets = await listSecrets({ tagSlugs: TAG_SLUG, includePersonalOverrides: "true" });

    expect(secrets.map(({ secretKey, secretValue, type }) => ({ secretKey, secretValue, type }))).toEqual([
      { secretKey: "DB_URL", secretValue: "mine", type: SecretType.Personal }
    ]);
  });

  test("returns the shared value when the caller does not ask for overrides", async () => {
    await createSecret("DB_URL", "shared", SecretType.Shared, [tagId]);
    await createSecret("DB_URL", "mine", SecretType.Personal);

    const secrets = await listSecrets({ tagSlugs: TAG_SLUG });

    expect(secrets.map(({ secretKey, secretValue }) => ({ secretKey, secretValue }))).toEqual([
      { secretKey: "DB_URL", secretValue: "shared" }
    ]);
  });

  test("leaves out an override whose shared secret does not have the tag", async () => {
    await createSecret("DB_URL", "shared", SecretType.Shared, [tagId]);
    await createSecret("API_KEY", "shared-key", SecretType.Shared);
    await createSecret("API_KEY", "my-key", SecretType.Personal);

    const secrets = await listSecrets({ tagSlugs: TAG_SLUG, includePersonalOverrides: "true" });

    expect(secrets.map(({ secretKey }) => secretKey)).toEqual(["DB_URL"]);
  });
});
