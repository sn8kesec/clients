import { HttpsProxyAgent } from "https-proxy-agent";
import { mock } from "jest-mock-extended";
import { BehaviorSubject, of } from "rxjs";

import { Account, AccountService } from "@bitwarden/common/auth/abstractions/account.service";
import { TokenService } from "@bitwarden/common/auth/abstractions/token.service";
import { ClientType, DeviceType } from "@bitwarden/common/enums";
import { VaultTimeoutSettingsService } from "@bitwarden/common/key-management/vault-timeout";
import { AppIdService } from "@bitwarden/common/platform/abstractions/app-id.service";
import {
  Environment,
  EnvironmentService,
} from "@bitwarden/common/platform/abstractions/environment.service";
import { LogService } from "@bitwarden/common/platform/abstractions/log.service";
import { PlatformUtilsService } from "@bitwarden/common/platform/abstractions/platform-utils.service";
import { UserId } from "@bitwarden/common/types/guid";

import { NodeApiService } from "./node-api.service";

jest.mock("https-proxy-agent", () => ({ HttpsProxyAgent: jest.fn() }));

describe("NodeApiService", () => {
  it("rechecks the sign-in after preparing the CLI proxy", async () => {
    const userId = "fixture-user" as UserId;
    const url = "https://config.example.test";
    const activeAccount = new BehaviorSubject<Account>({
      id: userId,
      sessionId: "original",
      name: undefined,
      email: "fixture@example.test",
      emailVerified: true,
      creationDate: undefined,
    });
    const accounts = mock<AccountService>();
    accounts.activeAccount$ = activeAccount;
    const environment = mock<EnvironmentService>();
    environment.getEnvironment$.mockReturnValue(
      of({ getApiUrl: () => url } satisfies Partial<Environment> as Environment),
    );
    const tokens = mock<TokenService>();
    tokens.getAccessToken.mockResolvedValue("fixture_token");
    const api = new NodeApiService(
      tokens,
      mock<PlatformUtilsService>({
        getDevice: () => DeviceType.LinuxCLI,
        getClientType: () => ClientType.Cli,
        getApplicationVersionNumber: async () => "1.0.0",
      }),
      environment,
      mock<AppIdService>(),
      jest.fn(),
      mock<LogService>(),
      jest.fn(),
      mock<VaultTimeoutSettingsService>(),
      accounts,
    );

    const proxy = process.env.http_proxy;
    process.env.http_proxy = "http://proxy.example.test:8080";
    jest.mocked(HttpsProxyAgent).mockImplementationOnce(() => {
      activeAccount.next({ ...activeAccount.value, sessionId: "replacement" });
      return {} as HttpsProxyAgent<string>;
    });
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(new Response());

    try {
      await expect(
        api.send("GET", "/config", null, userId, true, {
          expectedApiUrl: url,
          expectedAccountSessionId: "original",
        }),
      ).rejects.toThrow("The API request's environment or sign-in changed.");
      expect(HttpsProxyAgent).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      if (proxy == null) {
        delete process.env.http_proxy;
      } else {
        process.env.http_proxy = proxy;
      }
    }
  });
});
