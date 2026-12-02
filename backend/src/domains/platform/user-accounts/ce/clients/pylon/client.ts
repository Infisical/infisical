import axios from "axios";

import { TUserEngagementClient } from "../../services/dependencies";

const PYLON_API_URL = "https://api.usepylon.com";

export class PylonClient implements TUserEngagementClient {
  constructor(private readonly apiKey: string | undefined) {}

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async fileWish({
    title,
    bodyHtml,
    requesterEmail,
    requesterName
  }: {
    title: string;
    bodyHtml: string;
    requesterEmail: string | null;
    requesterName: string;
  }): Promise<void> {
    await axios.post(
      `${PYLON_API_URL}/issues`,
      {
        title,
        body_html: bodyHtml,
        requester_email: requesterEmail,
        requester_name: requesterName,
        tags: ["wish"]
      },
      { headers: { Authorization: `Bearer ${this.apiKey}` } }
    );
  }
}
