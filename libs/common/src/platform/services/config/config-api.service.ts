import { ApiService } from "../../../abstractions/api.service";
import { UserId } from "../../../types/guid";
import {
  ConfigApiServiceAbstraction,
  ConfigRenewalContext,
} from "../../abstractions/config/config-api.service.abstraction";
import { ServerConfigResponse } from "../../models/response/server-config.response";

export class ConfigApiService implements ConfigApiServiceAbstraction {
  constructor(private apiService: ApiService) {}

  async get(
    userId: UserId | null,
    expectedApiUrl: string,
    expectedAccountSessionId?: string,
    renewal?: ConfigRenewalContext,
  ): Promise<ServerConfigResponse> {
    // Authentication adds extra context to config responses, if the user has an access token, we want to use it
    // We don't particularly care about ensuring the token is valid and not expired, just that it exists
    let r: any;
    if (userId == null) {
      r = await this.apiService.send("GET", "/config", null, false, true, { expectedApiUrl });
    } else {
      r = await this.apiService.send("GET", "/config", null, userId, true, {
        expectedApiUrl,
        expectedAccountSessionId,
        renewExpiredToken: renewal != null,
        expectedIdentityUrl: renewal?.identityUrl,
        signal: renewal?.signal,
      });
    }

    return new ServerConfigResponse(r);
  }
}
