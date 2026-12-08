import { mock, MockProxy } from "jest-mock-extended";
import { BehaviorSubject, ObservedValueOf, of } from "rxjs";

import { newGuid } from "@bitwarden/guid";
import { UserId } from "@bitwarden/user-core";

import { mockAccountInfoWith } from "../../spec";
import { AccountService } from "../auth/abstractions/account.service";
import { TokenService } from "../auth/abstractions/token.service";
import { LogoutReason } from "../auth/logout";
import { EventRequest } from "../dirt/event-logs";
import { EventType } from "../dirt/event-logs/enums/event-type.enum";
import { DeviceType } from "../enums";
import {
  VaultTimeoutAction,
  VaultTimeoutSettingsService,
  VaultTimeoutStringType,
} from "../key-management/vault-timeout";
import { ErrorResponse } from "../models/response/error.response";
import { AppIdService } from "../platform/abstractions/app-id.service";
import { Environment, EnvironmentService } from "../platform/abstractions/environment.service";
import { UploadOptions } from "../platform/abstractions/file-upload/file-upload.service";
import { LogService } from "../platform/abstractions/log.service";
import { PlatformUtilsService } from "../platform/abstractions/platform-utils.service";

import { InsecureUrlNotAllowedError } from "./api-errors";
import { ApiService, EventUploadBatchSize, HttpOperations } from "./api.service";

describe("ApiService", () => {
  let tokenService: MockProxy<TokenService>;
  let platformUtilsService: MockProxy<PlatformUtilsService>;
  let environmentService: MockProxy<EnvironmentService>;
  let appIdService: MockProxy<AppIdService>;
  let refreshAccessTokenErrorCallback: jest.Mock<void, []>;
  let logService: MockProxy<LogService>;
  let logoutCallback: jest.Mock<Promise<void>, [reason: LogoutReason]>;
  let vaultTimeoutSettingsService: MockProxy<VaultTimeoutSettingsService>;
  let accountService: MockProxy<AccountService>;
  let httpOperations: MockProxy<HttpOperations>;

  let sut: ApiService;

  const testActiveUser = "activeUser" as UserId;
  const testInactiveUser = "inactiveUser" as UserId;
  const kdfFields = { Kdf: 0, KdfIterations: 600_000 };

  beforeEach(() => {
    tokenService = mock();
    platformUtilsService = mock();
    platformUtilsService.getDevice.mockReturnValue(DeviceType.ChromeExtension);

    environmentService = mock();
    appIdService = mock();
    refreshAccessTokenErrorCallback = jest.fn();
    logService = mock();
    logoutCallback = jest.fn();
    vaultTimeoutSettingsService = mock();
    accountService = mock();

    accountService.activeAccount$ = of({
      id: testActiveUser,
      ...mockAccountInfoWith({
        email: "user1@example.com",
        name: "Test Name",
      }),
    } satisfies ObservedValueOf<AccountService["activeAccount$"]>);

    httpOperations = mock();
    httpOperations.createRequest.mockImplementation((url, request) => {
      return {
        url: url,
        cache: request.cache,
        credentials: request.credentials,
        method: request.method,
        mode: request.mode,
        redirect: request.redirect,
        signal: request.signal ?? undefined,
        headers: new Headers(request.headers),
      } satisfies Partial<Request> as unknown as Request;
    });

    sut = new ApiService(
      tokenService,
      platformUtilsService,
      environmentService,
      appIdService,
      refreshAccessTokenErrorCallback,
      logService,
      logoutCallback,
      vaultTimeoutSettingsService,
      accountService,
      httpOperations,
      "custom-user-agent",
    );
  });

  describe("send", () => {
    it("handles ok GET", async () => {
      environmentService.environment$ = of({
        getApiUrl: () => "https://example.com",
      } satisfies Partial<Environment> as Environment);

      environmentService.getEnvironment$.mockReturnValue(
        of({
          getApiUrl: () => "https://authed.example.com",
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getAccessToken.mockResolvedValue("access_token");
      tokenService.tokenNeedsRefresh.mockResolvedValue(false);

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();

      nativeFetch.mockImplementation((request) => {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ hello: "world" }),
          headers: new Headers({
            "content-type": "application/json",
          }),
        } satisfies Partial<Response> as Response);
      });

      sut.nativeFetch = nativeFetch;

      const response = await sut.send("GET", "/something", null, true, true, {
        expectedApiUrl: "https://authed.example.com",
      });

      expect(nativeFetch).toHaveBeenCalledTimes(1);
      const request = nativeFetch.mock.calls[0][0];
      expect(request.url).toBe("https://authed.example.com/something");
      expect(request.redirect).toBe("error");
      // This should get set for users of send
      expect(request.cache).toBe("no-store");
      // TODO: Could expect on the credentials parameter
      expect(request.headers.get("Device-Type")).toBe("2"); // Chrome Extension
      // Custom user agent should get set
      expect(request.headers.get("User-Agent")).toBe("custom-user-agent");
      // This should be set when the caller has indicated there is a response
      expect(request.headers.get("Accept")).toBe("application/json");
      // If they have indicated that it's authed, then the authorization header should get set.
      expect(request.headers.get("Authorization")).toBe("Bearer access_token");
      // The response body
      expect(response).toEqual({ hello: "world" });
    });

    it("binds an unauthenticated config request to the global environment", async () => {
      environmentService.environment$ = of({
        getApiUrl: () => "https://account.example.com",
      } satisfies Partial<Environment> as Environment);
      environmentService.globalEnvironment$ = of({
        getApiUrl: () => "https://global.example.com",
      } satisfies Partial<Environment> as Environment);
      const nativeFetch = jest.fn<Promise<Response>, [Request]>().mockResolvedValue({
        status: 200,
        json: async () => ({ featureStates: {} }),
        headers: new Headers({ "content-type": "application/json" }),
      } satisfies Partial<Response> as Response);
      sut.nativeFetch = nativeFetch;

      await sut.send("GET", "/config", null, false, true, {
        expectedApiUrl: "https://global.example.com",
      });

      expect(nativeFetch).toHaveBeenCalledTimes(1);
      expect(nativeFetch.mock.calls[0][0].url).toBe("https://global.example.com/config");
      expect(nativeFetch.mock.calls[0][0].redirect).toBe("error");
    });

    it("rejects a changed environment before sending an authenticated request", async () => {
      environmentService.getEnvironment$.mockReturnValue(
        of({
          getApiUrl: () => "https://new.example.com",
        } satisfies Partial<Environment> as Environment),
      );
      sut.nativeFetch = jest.fn();

      await expect(
        sut.send("GET", "/config", null, testActiveUser, true, {
          expectedApiUrl: "https://previous.example.com",
        }),
      ).rejects.toThrow("The API request's environment or sign-in changed.");

      expect(tokenService.getAccessToken).not.toHaveBeenCalled();
      expect(sut.nativeFetch).not.toHaveBeenCalled();
    });

    it.each(["sign-in", "server URL"])(
      "does not retry a scoped 401 after the %s changes",
      async (changed) => {
        const account = {
          id: testActiveUser,
          ...mockAccountInfoWith({ sessionId: "initial-sign-in" }),
        };
        const activeAccount = new BehaviorSubject(account);
        accountService.activeAccount$ = activeAccount;
        const initialUrl = "https://initial.example.com";
        const environment = new BehaviorSubject<Environment>({
          getApiUrl: () => initialUrl,
        } satisfies Partial<Environment> as Environment);
        environmentService.getEnvironment$.mockReturnValue(environment);
        tokenService.getAccessToken.mockResolvedValue("initial_fixture_token");
        tokenService.tokenNeedsRefresh.mockResolvedValue(false);
        const fetch = jest.fn<Promise<Response>, [Request]>().mockImplementationOnce(async () => {
          if (changed === "sign-in") {
            activeAccount.next({ ...account, sessionId: "next-sign-in" });
          } else {
            environment.next({
              getApiUrl: () => "https://next.example.com",
            } satisfies Partial<Environment> as Environment);
          }
          tokenService.getAccessToken.mockResolvedValue("next_fixture_token");
          return { status: 401, headers: new Headers() } as Response;
        });
        sut.nativeFetch = fetch;

        await expect(
          sut.send("GET", "/config", null, testActiveUser, true, {
            expectedApiUrl: initialUrl,
            expectedAccountSessionId: account.sessionId,
          }),
        ).rejects.toThrow("The API request's environment or sign-in changed.");

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0][0].headers.get("Authorization")).toBe(
          "Bearer initial_fixture_token",
        );
        expect(logoutCallback).not.toHaveBeenCalled();
      },
    );

    it("does not send credentials if the server changes and changes back during credential lookup", async () => {
      const initialEnvironment = {
        getApiUrl: () => "https://initial.example.com",
      } satisfies Partial<Environment> as Environment;
      const environment = new BehaviorSubject(initialEnvironment);
      environmentService.getEnvironment$.mockReturnValue(environment);
      tokenService.tokenNeedsRefresh.mockResolvedValue(false);
      tokenService.getAccessToken.mockImplementationOnce(async () => {
        environment.next({
          getApiUrl: () => "https://transient.example.com",
        } satisfies Partial<Environment> as Environment);
        environment.next(initialEnvironment);
        return "fixture_token";
      });
      sut.nativeFetch = jest.fn();

      await expect(
        sut.send("GET", "/config", null, testActiveUser, true, {
          expectedApiUrl: initialEnvironment.getApiUrl(),
        }),
      ).rejects.toThrow("The API request's environment or sign-in changed.");

      expect(sut.nativeFetch).not.toHaveBeenCalled();
    });

    it("uses the current token without refreshing or logging out on a scoped 401", async () => {
      const currentUrl = "https://current.example.com";
      environmentService.getEnvironment$.mockReturnValue(
        of({ getApiUrl: () => currentUrl } satisfies Partial<Environment> as Environment),
      );
      tokenService.getAccessToken.mockResolvedValue("fixture_token");
      tokenService.tokenNeedsRefresh.mockResolvedValue(true);
      const fetch = jest
        .fn<Promise<Response>, [Request]>()
        .mockResolvedValue({ status: 401, headers: new Headers() } as Response);
      sut.nativeFetch = fetch;

      await expect(
        sut.send("GET", "/config", null, testActiveUser, true, { expectedApiUrl: currentUrl }),
      ).rejects.toMatchObject({ statusCode: 401 });

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(tokenService.tokenNeedsRefresh).not.toHaveBeenCalled();
      expect(logoutCallback).not.toHaveBeenCalled();
    });

    it("rechecks the sign-in after asynchronous request middleware", async () => {
      const account = { id: testActiveUser, ...mockAccountInfoWith({ sessionId: "initial" }) };
      const activeAccount = new BehaviorSubject(account);
      accountService.activeAccount$ = activeAccount;
      const currentUrl = "https://current.example.com";
      environmentService.getEnvironment$.mockReturnValue(
        of({ getApiUrl: () => currentUrl } satisfies Partial<Environment> as Environment),
      );
      tokenService.getAccessToken.mockResolvedValue("fixture_token");
      const originalFetch = globalThis.fetch;
      const fetch = jest.fn();
      globalThis.fetch = fetch;
      sut.addMiddleware(async (request, next) => {
        await Promise.resolve();
        activeAccount.next({ ...account, sessionId: "next" });
        return next(request);
      });

      try {
        await expect(
          sut.send("GET", "/config", null, testActiveUser, true, {
            expectedApiUrl: currentUrl,
            expectedAccountSessionId: account.sessionId,
          }),
        ).rejects.toThrow("The API request's environment or sign-in changed.");
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("renews and retries legacy config within its original request scope", async () => {
      const url = "https://config.example.com";
      const identityUrl = "https://identity.example.com";
      environmentService.getEnvironment$.mockReturnValue(
        of({
          getApiUrl: () => url,
          getIdentityUrl: () => identityUrl,
        } satisfies Partial<Environment> as Environment),
      );
      tokenService.getAccessToken.mockResolvedValueOnce("expired").mockResolvedValue("renewed");
      tokenService.tokenNeedsRefresh.mockResolvedValueOnce(true).mockResolvedValue(false);
      tokenService.getRefreshToken.mockResolvedValue("fixture_refresh");
      tokenService.decodeAccessToken
        .mockResolvedValueOnce({ client_id: "desktop" } as any)
        .mockResolvedValueOnce({ sub: testActiveUser } as any);
      vaultTimeoutSettingsService.getVaultTimeoutActionByUserId$.mockReturnValue(
        of(VaultTimeoutAction.Lock),
      );
      vaultTimeoutSettingsService.getVaultTimeoutByUserId$.mockReturnValue(
        of(VaultTimeoutStringType.Never),
      );
      tokenService.setTokens.mockResolvedValue({ accessToken: "renewed" } as any);
      const fetch = jest
        .fn<Promise<Response>, [Request]>()
        .mockResolvedValueOnce({
          status: 200,
          json: async () => ({
            access_token: "renewed",
            refresh_token: "rotated",
            token_type: "Bearer",
          }),
        } as Response)
        .mockResolvedValueOnce({ status: 401, headers: new Headers() } as Response)
        .mockResolvedValueOnce({
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({ featureStates: {} }),
        } as Response);
      sut.nativeFetch = fetch;

      await expect(
        sut.send("GET", "/config", null, testActiveUser, true, {
          expectedApiUrl: url,
          renewExpiredToken: true,
        }),
      ).resolves.toEqual({ featureStates: {} });

      expect(fetch.mock.calls.map(([request]) => request.url)).toEqual([
        identityUrl + "/connect/token",
        url + "/config",
        url + "/config",
      ]);
      expect(fetch.mock.calls[1][0].headers.get("Authorization")).toBe("Bearer renewed");
      expect(tokenService.setTokens).toHaveBeenCalledWith(
        "renewed",
        VaultTimeoutAction.Lock,
        VaultTimeoutStringType.Never,
        "rotated",
        undefined,
        expect.any(Function),
      );
    });

    it("rejects a renewal if the configured identity URL already changed", async () => {
      const url = "https://config.example.com";
      environmentService.getEnvironment$.mockReturnValue(
        of({
          getApiUrl: () => url,
          getIdentityUrl: () => "https://replacement-identity.example.com",
        } satisfies Partial<Environment> as Environment),
      );
      sut.nativeFetch = jest.fn();

      await expect(
        sut.send("GET", "/config", null, testActiveUser, true, {
          expectedApiUrl: url,
          expectedIdentityUrl: "https://identity.example.com",
          renewExpiredToken: true,
        }),
      ).rejects.toThrow("The API request's environment or sign-in changed.");

      expect(tokenService.getAccessToken).not.toHaveBeenCalled();
      expect(sut.nativeFetch).not.toHaveBeenCalled();
    });

    it("does not dispatch a legacy token renewal after the sign-in changes", async () => {
      const account = { id: testActiveUser, ...mockAccountInfoWith({ sessionId: "original" }) };
      const activeAccount = new BehaviorSubject(account);
      accountService.activeAccount$ = activeAccount;
      const url = "https://config.example.com";
      environmentService.getEnvironment$.mockReturnValue(
        of({
          getApiUrl: () => url,
          getIdentityUrl: () => "https://identity.example.com",
        } satisfies Partial<Environment> as Environment),
      );
      tokenService.getAccessToken.mockResolvedValue("expired");
      tokenService.tokenNeedsRefresh.mockResolvedValue(true);
      tokenService.getRefreshToken.mockImplementation(async () => {
        activeAccount.next({ ...account, sessionId: "replacement" });
        return "fixture_refresh";
      });
      tokenService.decodeAccessToken.mockResolvedValue({ client_id: "desktop" } as any);
      sut.nativeFetch = jest.fn();

      await expect(
        sut.send("GET", "/config", null, testActiveUser, true, {
          expectedApiUrl: url,
          expectedAccountSessionId: account.sessionId,
          renewExpiredToken: true,
        }),
      ).rejects.toThrow("The API request's environment or sign-in changed.");

      expect(sut.nativeFetch).not.toHaveBeenCalled();
      expect(tokenService.setTokens).not.toHaveBeenCalled();
    });

    it("persists a rotated refresh token if a legacy config read cancels after token dispatch", async () => {
      const account = { id: testActiveUser, ...mockAccountInfoWith({ sessionId: "original" }) };
      accountService.activeAccount$ = new BehaviorSubject(account);
      const url = "https://config.example.com";
      const identityUrl = "https://identity.example.com";
      environmentService.getEnvironment$.mockReturnValue(
        of({
          getApiUrl: () => url,
          getIdentityUrl: () => identityUrl,
        } satisfies Partial<Environment> as Environment),
      );
      tokenService.getAccessToken.mockResolvedValue("expired");
      tokenService.tokenNeedsRefresh.mockResolvedValue(true);
      tokenService.getRefreshToken.mockResolvedValue("fixture_refresh");
      tokenService.decodeAccessToken
        .mockResolvedValueOnce({ client_id: "desktop" } as any)
        .mockResolvedValueOnce({ sub: testActiveUser } as any);
      vaultTimeoutSettingsService.getVaultTimeoutActionByUserId$.mockReturnValue(
        of(VaultTimeoutAction.Lock),
      );
      vaultTimeoutSettingsService.getVaultTimeoutByUserId$.mockReturnValue(
        of(VaultTimeoutStringType.Never),
      );
      tokenService.setTokens.mockResolvedValue({ accessToken: "renewed" } as any);

      const controller = new AbortController();
      const fetch = jest.fn<Promise<Response>, [Request]>().mockImplementationOnce(async () => {
        controller.abort();
        return {
          status: 200,
          json: async () => ({
            access_token: "renewed",
            refresh_token: "rotated",
            token_type: "Bearer",
          }),
        } as Response;
      });
      sut.nativeFetch = fetch;

      await expect(
        sut.send("GET", "/config", null, testActiveUser, true, {
          expectedApiUrl: url,
          expectedIdentityUrl: identityUrl,
          expectedAccountSessionId: account.sessionId,
          renewExpiredToken: true,
          signal: controller.signal,
        }),
      ).rejects.toThrow("The API request's environment or sign-in changed.");

      expect(fetch.mock.calls.map(([request]) => request.url)).toEqual([
        identityUrl + "/connect/token",
      ]);
      expect(tokenService.setTokens).toHaveBeenCalledWith(
        "renewed",
        VaultTimeoutAction.Lock,
        VaultTimeoutStringType.Never,
        "rotated",
        undefined,
        expect.any(Function),
      );
    });

    it("does not fail an ordinary API request when a shared legacy config refresh cancels", async () => {
      const account = { id: testActiveUser, ...mockAccountInfoWith({ sessionId: "original" }) };
      accountService.activeAccount$ = new BehaviorSubject(account);
      const url = "https://config.example.com";
      const identityUrl = "https://identity.example.com";
      environmentService.getEnvironment$.mockReturnValue(
        of({
          getApiUrl: () => url,
          getIdentityUrl: () => identityUrl,
        } satisfies Partial<Environment> as Environment),
      );
      tokenService.getAccessToken.mockResolvedValue("expired");
      tokenService.tokenNeedsRefresh.mockResolvedValue(true);
      tokenService.getRefreshToken.mockResolvedValue("fixture_refresh");
      tokenService.decodeAccessToken
        .mockResolvedValueOnce({ client_id: "desktop" } as any)
        .mockResolvedValueOnce({ sub: testActiveUser } as any);
      vaultTimeoutSettingsService.getVaultTimeoutActionByUserId$.mockReturnValue(
        of(VaultTimeoutAction.Lock),
      );
      vaultTimeoutSettingsService.getVaultTimeoutByUserId$.mockReturnValue(
        of(VaultTimeoutStringType.Never),
      );
      tokenService.setTokens.mockResolvedValue({ accessToken: "renewed" } as any);

      let markTokenDispatched: () => void;
      const tokenDispatched = new Promise<void>((resolve) => (markTokenDispatched = resolve));
      let resolveTokenResponse: (response: Response) => void;
      const tokenResponse = new Promise<Response>((resolve) => (resolveTokenResponse = resolve));
      const fetch = jest
        .fn<Promise<Response>, [Request]>()
        .mockImplementationOnce(() => {
          markTokenDispatched();
          return tokenResponse;
        })
        .mockResolvedValueOnce({
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({ profile: true }),
        } as Response);
      sut.nativeFetch = fetch;

      const controller = new AbortController();
      const configPromise = sut.send("GET", "/config", null, testActiveUser, true, {
        expectedApiUrl: url,
        expectedIdentityUrl: identityUrl,
        expectedAccountSessionId: account.sessionId,
        renewExpiredToken: true,
        signal: controller.signal,
      });
      await tokenDispatched;

      const apiPromise = sut.send("GET", "/accounts/profile", null, testActiveUser, true);
      await Promise.resolve();
      await Promise.resolve();
      controller.abort();

      resolveTokenResponse({
        status: 200,
        json: async () => ({
          access_token: "renewed",
          refresh_token: "rotated",
          token_type: "Bearer",
        }),
      } as Response);

      await expect(configPromise).rejects.toThrow(
        "The API request's environment or sign-in changed.",
      );
      await expect(apiPromise).resolves.toEqual({ profile: true });
      expect(tokenService.setTokens).toHaveBeenCalledTimes(1);
      expect(fetch.mock.calls.map(([request]) => request.url)).toEqual([
        identityUrl + "/connect/token",
        url + "/accounts/profile",
      ]);
      expect(fetch.mock.calls[1][0].headers.get("Authorization")).toBe("Bearer renewed");
    });

    it.each(["switch", "logout"])(
      "handles a rotated refresh token across an active-account %s during legacy renewal",
      async (transition) => {
        const accountInfo = mockAccountInfoWith({ sessionId: "original" });
        const otherInfo = mockAccountInfoWith({
          email: "other@example.com",
          sessionId: "other-session",
        });
        const accounts = new BehaviorSubject({
          [testActiveUser]: accountInfo,
          [testInactiveUser]: otherInfo,
        });
        const activeAccount = new BehaviorSubject({ id: testActiveUser, ...accountInfo });
        accountService.accounts$ = accounts;
        accountService.activeAccount$ = activeAccount;
        const url = "https://config.example.com";
        const identityUrl = "https://identity.example.com";
        environmentService.getEnvironment$.mockReturnValue(
          of({
            getApiUrl: () => url,
            getIdentityUrl: () => identityUrl,
          } satisfies Partial<Environment> as Environment),
        );
        tokenService.getAccessToken.mockResolvedValue("expired");
        tokenService.tokenNeedsRefresh.mockResolvedValue(true);
        tokenService.getRefreshToken.mockResolvedValue("fixture_refresh");
        tokenService.decodeAccessToken
          .mockResolvedValueOnce({ client_id: "desktop" } as any)
          .mockResolvedValueOnce({ sub: testActiveUser } as any);
        vaultTimeoutSettingsService.getVaultTimeoutActionByUserId$.mockReturnValue(
          of(VaultTimeoutAction.Lock),
        );
        vaultTimeoutSettingsService.getVaultTimeoutByUserId$.mockReturnValue(
          of(VaultTimeoutStringType.Never),
        );
        tokenService.setTokens.mockResolvedValue({ accessToken: "renewed" } as any);

        const fetch = jest.fn<Promise<Response>, [Request]>().mockImplementationOnce(async () => {
          if (transition === "switch") {
            activeAccount.next({ id: testInactiveUser, ...otherInfo });
          } else {
            accounts.next({
              ...accounts.value,
              [testActiveUser]: {
                email: "",
                emailVerified: false,
                name: undefined,
                creationDate: undefined,
                sessionId: undefined,
              },
            });
            activeAccount.next(null);
          }
          return {
            status: 200,
            json: async () => ({
              access_token: "renewed",
              refresh_token: "rotated",
              token_type: "Bearer",
            }),
          } as Response;
        });
        sut.nativeFetch = fetch;

        await expect(
          sut.send("GET", "/config", null, testActiveUser, true, {
            expectedApiUrl: url,
            expectedIdentityUrl: identityUrl,
            expectedAccountSessionId: accountInfo.sessionId,
            renewExpiredToken: true,
          }),
        ).rejects.toThrow("The API request's environment or sign-in changed.");

        expect(fetch.mock.calls.map(([request]) => request.url)).toEqual([
          identityUrl + "/connect/token",
        ]);
        if (transition === "switch") {
          expect(tokenService.setTokens).toHaveBeenCalledTimes(1);
        } else {
          expect(tokenService.setTokens).not.toHaveBeenCalled();
        }
      },
    );

    it.each(["current", "switched", "api-url-changed"])(
      "handles invalid_grant for an ordinary API waiter joining a legacy refresh when sign-in is %s",
      async (state) => {
        const accountInfo = mockAccountInfoWith({ sessionId: "original" });
        const otherInfo = mockAccountInfoWith({
          email: "other@example.com",
          sessionId: "other-session",
        });
        const accounts = new BehaviorSubject({
          [testActiveUser]: accountInfo,
          [testInactiveUser]: otherInfo,
        });
        const activeAccount = new BehaviorSubject({ id: testActiveUser, ...accountInfo });
        accountService.accounts$ = accounts;
        accountService.activeAccount$ = activeAccount;
        const url = "https://config.example.com";
        const identityUrl = "https://identity.example.com";
        const environment = new BehaviorSubject({
          getApiUrl: () => url,
          getIdentityUrl: () => identityUrl,
        } satisfies Partial<Environment> as Environment);
        environmentService.getEnvironment$.mockReturnValue(environment);
        tokenService.getAccessToken.mockResolvedValue("expired");
        tokenService.tokenNeedsRefresh.mockResolvedValue(true);
        tokenService.getRefreshToken.mockResolvedValue("fixture_refresh");
        tokenService.decodeAccessToken.mockResolvedValueOnce({ client_id: "desktop" } as any);
        const sharedRefreshOpenAtLogout: boolean[] = [];
        logoutCallback.mockImplementation(async () => {
          sharedRefreshOpenAtLogout.push((sut as any).refreshTokenPromise.has(testActiveUser));
        });

        let markTokenDispatched: () => void;
        const tokenDispatched = new Promise<void>((resolve) => (markTokenDispatched = resolve));
        let resolveTokenResponse: (response: Response) => void;
        const tokenResponse = new Promise<Response>((resolve) => (resolveTokenResponse = resolve));
        const fetch = jest.fn<Promise<Response>, [Request]>().mockImplementationOnce(() => {
          markTokenDispatched();
          return tokenResponse;
        });
        sut.nativeFetch = fetch;

        const controller = new AbortController();
        const configPromise = sut.send("GET", "/config", null, testActiveUser, true, {
          expectedApiUrl: url,
          expectedIdentityUrl: identityUrl,
          expectedAccountSessionId: accountInfo.sessionId,
          renewExpiredToken: true,
          signal: controller.signal,
        });
        await tokenDispatched;

        const apiPromise = sut.send("GET", "/accounts/profile", null, testActiveUser, true);
        await Promise.resolve();
        await Promise.resolve();
        controller.abort();
        if (state === "switched") {
          activeAccount.next({ id: testInactiveUser, ...otherInfo });
        } else if (state === "api-url-changed") {
          environment.next({
            getApiUrl: () => "https://replacement-api.example.com",
            getIdentityUrl: () => identityUrl,
          } satisfies Partial<Environment> as Environment);
        }

        resolveTokenResponse({
          status: 400,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({ error: "invalid_grant" }),
        } as Response);

        await expect(configPromise).rejects.toMatchObject({ statusCode: 400 });
        await expect(apiPromise).rejects.toMatchObject({ statusCode: 400 });
        if (state === "switched") {
          expect(logoutCallback).not.toHaveBeenCalled();
        } else {
          expect(logoutCallback).toHaveBeenCalledTimes(1);
          expect(logoutCallback).toHaveBeenCalledWith("sessionExpired");
          // Callers that arrive while the accepted logout runs share it instead of starting another.
          expect(sharedRefreshOpenAtLogout).toEqual([true]);
        }
      },
    );

    it("shares an accepted invalid_grant logout with an ordinary request that arrives during it", async () => {
      const account = { id: testActiveUser, ...mockAccountInfoWith({ sessionId: "original" }) };
      accountService.accounts$ = new BehaviorSubject({ [testActiveUser]: account });
      accountService.activeAccount$ = new BehaviorSubject(account);
      const url = "https://config.example.com";
      const identityUrl = "https://identity.example.com";
      environmentService.getEnvironment$.mockReturnValue(
        of({
          getApiUrl: () => url,
          getIdentityUrl: () => identityUrl,
        } satisfies Partial<Environment> as Environment),
      );
      tokenService.getAccessToken.mockResolvedValue("expired");
      tokenService.tokenNeedsRefresh.mockResolvedValue(true);
      tokenService.getRefreshToken.mockResolvedValue("fixture_refresh");
      tokenService.decodeAccessToken.mockResolvedValue({ client_id: "desktop" } as any);
      let markTokenDispatched: () => void;
      const tokenDispatched = new Promise<void>((resolve) => (markTokenDispatched = resolve));
      let resolveTokenResponse: (response: Response) => void;
      const tokenResponse = new Promise<Response>((resolve) => (resolveTokenResponse = resolve));
      const fetch = jest.fn<Promise<Response>, [Request]>().mockImplementation(() => {
        markTokenDispatched();
        return tokenResponse;
      });
      sut.nativeFetch = fetch;

      let lateRequest: Promise<unknown>;
      const configPromise = sut.send("GET", "/config", null, testActiveUser, true, {
        expectedApiUrl: url,
        expectedIdentityUrl: identityUrl,
        expectedAccountSessionId: account.sessionId,
        renewExpiredToken: true,
      });
      await tokenDispatched;
      const apiPromise = sut.send("GET", "/accounts/profile", null, testActiveUser, true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      logoutCallback.mockImplementation(async () => {
        lateRequest = sut.send("GET", "/sync", null, testActiveUser, true).catch((e) => e);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      resolveTokenResponse({
        status: 400,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({ error: "invalid_grant" }),
      } as Response);

      await expect(configPromise).rejects.toMatchObject({ statusCode: 400 });
      await expect(apiPromise).rejects.toMatchObject({ statusCode: 400 });
      await expect(lateRequest).resolves.toMatchObject({ statusCode: 400 });

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(logoutCallback).toHaveBeenCalledTimes(1);
    });

    it("lets an ordinary request after a scoped-only invalid_grant run its own refresh and logout", async () => {
      const account = { id: testActiveUser, ...mockAccountInfoWith({ sessionId: "original" }) };
      accountService.accounts$ = new BehaviorSubject({ [testActiveUser]: account });
      accountService.activeAccount$ = new BehaviorSubject(account);
      const url = "https://config.example.com";
      const identityUrl = "https://identity.example.com";
      environmentService.getEnvironment$.mockReturnValue(
        of({
          getApiUrl: () => url,
          getIdentityUrl: () => identityUrl,
        } satisfies Partial<Environment> as Environment),
      );
      tokenService.getAccessToken.mockResolvedValue("expired");
      tokenService.tokenNeedsRefresh.mockResolvedValue(true);
      tokenService.getRefreshToken.mockResolvedValue("fixture_refresh");
      tokenService.decodeAccessToken.mockResolvedValue({ client_id: "desktop" } as any);
      const invalidGrant = () =>
        ({
          status: 400,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({ error: "invalid_grant" }),
        }) as Response;
      const fetch = jest
        .fn<Promise<Response>, [Request]>()
        .mockResolvedValueOnce(invalidGrant())
        .mockResolvedValueOnce(invalidGrant());
      sut.nativeFetch = fetch;

      await expect(
        sut.send("GET", "/config", null, testActiveUser, true, {
          expectedApiUrl: url,
          expectedIdentityUrl: identityUrl,
          expectedAccountSessionId: account.sessionId,
          renewExpiredToken: true,
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(logoutCallback).not.toHaveBeenCalled();

      await expect(
        sut.send("GET", "/accounts/profile", null, testActiveUser, true),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(logoutCallback).toHaveBeenCalledTimes(1);
      expect(logoutCallback).toHaveBeenCalledWith("sessionExpired");
    });

    it("authenticates with non-active user when user is passed in", async () => {
      environmentService.environment$ = of({
        getApiUrl: () => "https://example.com",
      } satisfies Partial<Environment> as Environment);

      environmentService.getEnvironment$.calledWith(testInactiveUser).mockReturnValueOnce(
        of({
          getApiUrl: () => "https://inactive.example.com",
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getAccessToken
        .calledWith(testInactiveUser)
        .mockResolvedValue("inactive_access_token");

      tokenService.tokenNeedsRefresh.calledWith(testInactiveUser).mockResolvedValue(false);

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();

      nativeFetch.mockImplementation((request) => {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ hello: "world" }),
          headers: new Headers({
            "content-type": "application/json",
          }),
        } satisfies Partial<Response> as Response);
      });

      sut.nativeFetch = nativeFetch;

      const response = await sut.send(
        "GET",
        "/something",
        null,
        testInactiveUser,
        true,
        null,
        null,
      );

      expect(nativeFetch).toHaveBeenCalledTimes(1);
      const request = nativeFetch.mock.calls[0][0];
      expect(request.url).toBe("https://inactive.example.com/something");
      // This should get set for users of send
      expect(request.cache).toBe("no-store");
      // TODO: Could expect on the credentials parameter
      expect(request.headers.get("Device-Type")).toBe("2"); // Chrome Extension
      // Custom user agent should get set
      expect(request.headers.get("User-Agent")).toBe("custom-user-agent");
      // This should be set when the caller has indicated there is a response
      expect(request.headers.get("Accept")).toBe("application/json");
      // If they have indicated that it's authed, then the authorization header should get set.
      expect(request.headers.get("Authorization")).toBe("Bearer inactive_access_token");
      // The response body
      expect(response).toEqual({ hello: "world" });
    });

    const cases: {
      name: string;
      authedOrUserId: boolean | UserId;
      expectedEffectiveUser: UserId;
    }[] = [
      {
        name: "refreshes active user when true passed in for auth",
        authedOrUserId: true,
        expectedEffectiveUser: testActiveUser,
      },
      {
        name: "refreshes access token when the user passed in happens to be the active one",
        authedOrUserId: testActiveUser,
        expectedEffectiveUser: testActiveUser,
      },
      {
        name: "refreshes access token when the user passed in happens to be inactive",
        authedOrUserId: testInactiveUser,
        expectedEffectiveUser: testInactiveUser,
      },
    ];

    it.each(cases)("$name does", async ({ authedOrUserId, expectedEffectiveUser }) => {
      environmentService.getEnvironment$.calledWith(expectedEffectiveUser).mockReturnValue(
        of({
          getApiUrl: () => `https://${expectedEffectiveUser}.example.com`,
          getIdentityUrl: () => `https://${expectedEffectiveUser}.identity.example.com`,
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getAccessToken
        .calledWith(expectedEffectiveUser)
        .mockResolvedValue(`${expectedEffectiveUser}_access_token`);

      tokenService.tokenNeedsRefresh.calledWith(expectedEffectiveUser).mockResolvedValue(true);

      tokenService.getRefreshToken
        .calledWith(expectedEffectiveUser)
        .mockResolvedValue(`${expectedEffectiveUser}_refresh_token`);

      tokenService.decodeAccessToken
        .calledWith(expectedEffectiveUser)
        .mockResolvedValue({ client_id: "web" });

      tokenService.decodeAccessToken
        .calledWith(`${expectedEffectiveUser}_new_access_token`)
        .mockResolvedValue({ sub: expectedEffectiveUser });

      vaultTimeoutSettingsService.getVaultTimeoutActionByUserId$
        .calledWith(expectedEffectiveUser)
        .mockReturnValue(of(VaultTimeoutAction.Lock));

      vaultTimeoutSettingsService.getVaultTimeoutByUserId$
        .calledWith(expectedEffectiveUser)
        .mockReturnValue(of(VaultTimeoutStringType.Never));

      tokenService.setTokens
        .calledWith(
          `${expectedEffectiveUser}_new_access_token`,
          VaultTimeoutAction.Lock,
          VaultTimeoutStringType.Never,
          `${expectedEffectiveUser}_new_refresh_token`,
        )
        .mockResolvedValue({ accessToken: `${expectedEffectiveUser}_refreshed_access_token` });

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();

      nativeFetch.mockImplementation((request) => {
        if (request.url.includes("identity")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                access_token: `${expectedEffectiveUser}_new_access_token`,
                token_type: "Bearer",
                refresh_token: `${expectedEffectiveUser}_new_refresh_token`,
                ...kdfFields,
              }),
          } satisfies Partial<Response> as Response);
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ hello: "world" }),
          headers: new Headers({
            "content-type": "application/json",
          }),
        } satisfies Partial<Response> as Response);
      });

      sut.nativeFetch = nativeFetch;

      await sut.send("GET", "/something", null, authedOrUserId, true, null, null);

      expect(nativeFetch).toHaveBeenCalledTimes(2);
    });
  });

  const errorData: {
    name: string;
    input: Partial<Response>;
    error: Partial<ErrorResponse>;
  }[] = [
    {
      name: "json response in camel case",
      input: {
        json: () => Promise.resolve({ message: "Something bad happened." }),
        headers: new Headers({
          "content-type": "application/json",
        }),
      },
      error: {
        message: "Something bad happened.",
      },
    },
    {
      name: "json response in pascal case",
      input: {
        json: () => Promise.resolve({ Message: "Something bad happened." }),
        headers: new Headers({
          "content-type": "application/json",
        }),
      },
      error: {
        message: "Something bad happened.",
      },
    },
    {
      name: "json response with charset in content type",
      input: {
        json: () => Promise.resolve({ message: "Something bad happened." }),
        headers: new Headers({
          "content-type": "application/json; charset=utf-8",
        }),
      },
      error: {
        message: "Something bad happened.",
      },
    },
    {
      name: "text/plain response",
      input: {
        text: () => Promise.resolve("Something bad happened."),
        headers: new Headers({
          "content-type": "text/plain",
        }),
      },
      error: {
        message: "Something bad happened.",
      },
    },
  ];

  it.each(errorData)(
    "throws error-like response when not ok response with $name",
    async ({ input, error }) => {
      environmentService.getEnvironment$.calledWith(testActiveUser).mockReturnValue(
        of({
          getApiUrl: () => "https://example.com",
        } satisfies Partial<Environment> as Environment),
      );

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();

      nativeFetch.mockImplementation((request) => {
        return Promise.resolve({
          ok: false,
          status: 400,
          ...input,
        } satisfies Partial<Response> as Response);
      });

      sut.nativeFetch = nativeFetch;

      await expect(
        async () => await sut.send("GET", "/something", null, true, true, null, null),
      ).rejects.toMatchObject(error);
    },
  );

  it("throws error when trying to fetch an insecure URL", async () => {
    environmentService.getEnvironment$.calledWith(testActiveUser).mockReturnValue(
      of({
        getApiUrl: () => "http://example.com",
      } satisfies Partial<Environment> as Environment),
    );

    const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();
    nativeFetch.mockImplementation((request) => {
      return Promise.resolve({
        ok: true,
        status: 204,
        headers: new Headers(),
      } satisfies Partial<Response> as Response);
    });
    sut.nativeFetch = nativeFetch;

    await expect(
      async () => await sut.send("GET", "/something", null, true, true, null),
    ).rejects.toThrow(InsecureUrlNotAllowedError);
    expect(nativeFetch).not.toHaveBeenCalled();
  });

  describe("When a 401 Unauthorized status is received", () => {
    it("retries request with refreshed token when initial request with access token returns 401", async () => {
      // This test verifies the 401 retry flow:
      // 1. Initial request with valid token returns 401 (token expired server-side)
      // 2. After 401, buildRequest is called again, which checks tokenNeedsRefresh
      // 3. tokenNeedsRefresh returns true, triggering refreshToken via getActiveBearerToken
      // 4. refreshToken makes an HTTP call to /connect/token to get new tokens
      // 5. setTokens is called to store the new tokens, returning the refreshed access token
      // 6. Request is retried with the refreshed token and succeeds
      environmentService.getEnvironment$.calledWith(testActiveUser).mockReturnValue(
        of({
          getApiUrl: () => "https://example.com",
          getIdentityUrl: () => "https://identity.example.com",
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getAccessToken.calledWith(testActiveUser).mockResolvedValue("access_token");
      // First call (initial request): token doesn't need refresh yet
      // Subsequent calls (after 401): token needs refresh, triggering the refresh flow
      tokenService.tokenNeedsRefresh
        .calledWith(testActiveUser)
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);

      tokenService.getRefreshToken.calledWith(testActiveUser).mockResolvedValue("refresh_token");

      tokenService.decodeAccessToken
        .calledWith(testActiveUser)
        .mockResolvedValue({ client_id: "web" });

      tokenService.decodeAccessToken
        .calledWith("new_access_token")
        .mockResolvedValue({ sub: testActiveUser });

      vaultTimeoutSettingsService.getVaultTimeoutActionByUserId$
        .calledWith(testActiveUser)
        .mockReturnValue(of(VaultTimeoutAction.Lock));

      vaultTimeoutSettingsService.getVaultTimeoutByUserId$
        .calledWith(testActiveUser)
        .mockReturnValue(of(VaultTimeoutStringType.Never));

      tokenService.setTokens
        .calledWith(
          "new_access_token",
          VaultTimeoutAction.Lock,
          VaultTimeoutStringType.Never,
          "new_refresh_token",
        )
        .mockResolvedValue({ accessToken: "new_access_token" });

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();
      let callCount = 0;

      nativeFetch.mockImplementation((request) => {
        callCount++;

        // First call: initial request with expired token returns 401
        if (callCount === 1) {
          return Promise.resolve({
            ok: false,
            status: 401,
            json: () => Promise.resolve({ message: "Unauthorized" }),
            headers: new Headers({
              "content-type": "application/json",
            }),
          } satisfies Partial<Response> as Response);
        }

        // Second call: token refresh request
        if (callCount === 2 && request.url.includes("identity")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                access_token: "new_access_token",
                token_type: "Bearer",
                refresh_token: "new_refresh_token",
                ...kdfFields,
              }),
          } satisfies Partial<Response> as Response);
        }

        // Third call: retry with refreshed token succeeds
        if (callCount === 3) {
          expect(request.headers.get("Authorization")).toBe("Bearer new_access_token");
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ data: "success" }),
            headers: new Headers({
              "content-type": "application/json",
            }),
          } satisfies Partial<Response> as Response);
        }

        throw new Error(`Unexpected call #${callCount}: ${request.method} ${request.url}`);
      });

      sut.nativeFetch = nativeFetch;

      const response = await sut.send("GET", "/something", null, true, true, null, null);

      expect(nativeFetch).toHaveBeenCalledTimes(3);
      expect(response).toEqual({ data: "success" });
    });

    it("does not retry when request has no access token and returns 401", async () => {
      environmentService.environment$ = of({
        getApiUrl: () => "https://example.com",
      } satisfies Partial<Environment> as Environment);

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();

      nativeFetch.mockImplementation((request) => {
        return Promise.resolve({
          ok: false,
          status: 401,
          json: () => Promise.resolve({ message: "Unauthorized" }),
          headers: new Headers({
            "content-type": "application/json",
          }),
        } satisfies Partial<Response> as Response);
      });

      sut.nativeFetch = nativeFetch;

      await expect(
        async () => await sut.send("GET", "/something", null, false, true, null, null),
      ).rejects.toMatchObject({ message: "Unauthorized" });

      // Should only be called once (no retry)
      expect(nativeFetch).toHaveBeenCalledTimes(1);
    });

    it("does not retry when request returns non-401 error", async () => {
      environmentService.getEnvironment$.calledWith(testActiveUser).mockReturnValue(
        of({
          getApiUrl: () => "https://example.com",
          getIdentityUrl: () => "https://identity.example.com",
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getAccessToken.calledWith(testActiveUser).mockResolvedValue("valid_token");
      tokenService.tokenNeedsRefresh.calledWith(testActiveUser).mockResolvedValue(false);

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();

      nativeFetch.mockImplementation((request) => {
        return Promise.resolve({
          ok: false,
          status: 400,
          json: () => Promise.resolve({ message: "Bad Request" }),
          headers: new Headers({
            "content-type": "application/json",
          }),
        } satisfies Partial<Response> as Response);
      });

      sut.nativeFetch = nativeFetch;

      await expect(
        async () => await sut.send("GET", "/something", null, true, true, null, null),
      ).rejects.toMatchObject({ message: "Bad Request" });

      // Should only be called once (no retry for non-401 errors)
      expect(nativeFetch).toHaveBeenCalledTimes(1);
    });

    it("does not attempt to log out unauthenticated user", async () => {
      environmentService.environment$ = of({
        getApiUrl: () => "https://example.com",
      } satisfies Partial<Environment> as Environment);

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();

      nativeFetch.mockImplementation((request) => {
        return Promise.resolve({
          ok: false,
          status: 401,
          json: () => Promise.resolve({ message: "Unauthorized" }),
          headers: new Headers({
            "content-type": "application/json",
          }),
        } satisfies Partial<Response> as Response);
      });

      sut.nativeFetch = nativeFetch;

      await expect(
        async () => await sut.send("GET", "/something", null, false, true, null, null),
      ).rejects.toMatchObject({ message: "Unauthorized" });

      expect(logoutCallback).not.toHaveBeenCalled();
    });

    it("does not retry when hasResponse is false", async () => {
      environmentService.environment$ = of({
        getApiUrl: () => "https://example.com",
      } satisfies Partial<Environment> as Environment);

      environmentService.getEnvironment$.calledWith(testActiveUser).mockReturnValue(
        of({
          getApiUrl: () => "https://example.com",
          getIdentityUrl: () => "https://identity.example.com",
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getAccessToken.calledWith(testActiveUser).mockResolvedValue("expired_token");
      tokenService.tokenNeedsRefresh.calledWith(testActiveUser).mockResolvedValue(false);

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();

      nativeFetch.mockImplementation((request) => {
        return Promise.resolve({
          ok: false,
          status: 401,
          json: () => Promise.resolve({ message: "Unauthorized" }),
          headers: new Headers({
            "content-type": "application/json",
          }),
        } satisfies Partial<Response> as Response);
      });

      sut.nativeFetch = nativeFetch;

      // When hasResponse is false, the method should throw even though no retry happens
      await expect(
        async () => await sut.send("POST", "/something", null, true, false, null, null),
      ).rejects.toMatchObject({ message: "Unauthorized" });

      // Should only be called once (no retry when hasResponse is false)
      expect(nativeFetch).toHaveBeenCalledTimes(1);
    });

    it("uses original user token for retry even if active user changes between requests", async () => {
      // Setup: Initial request is for testActiveUser, but during the retry, the active user switches
      // to testInactiveUser. The retry should still use testActiveUser's refreshed token.

      let activeUserId = testActiveUser;

      // Mock accountService to return different active users based on when it's called
      accountService.activeAccount$ = of({
        id: activeUserId,
        ...mockAccountInfoWith({
          email: "user1@example.com",
          name: "Test Name",
        }),
      } satisfies ObservedValueOf<AccountService["activeAccount$"]>);

      environmentService.getEnvironment$.calledWith(testActiveUser).mockReturnValue(
        of({
          getApiUrl: () => "https://example.com",
          getIdentityUrl: () => "https://identity.example.com",
        } satisfies Partial<Environment> as Environment),
      );

      environmentService.getEnvironment$.calledWith(testInactiveUser).mockReturnValue(
        of({
          getApiUrl: () => "https://inactive.example.com",
          getIdentityUrl: () => "https://identity.inactive.example.com",
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getAccessToken
        .calledWith(testActiveUser)
        .mockResolvedValue("active_access_token");
      tokenService.tokenNeedsRefresh
        .calledWith(testActiveUser)
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);

      tokenService.getRefreshToken
        .calledWith(testActiveUser)
        .mockResolvedValue("active_refresh_token");

      tokenService.decodeAccessToken
        .calledWith(testActiveUser)
        .mockResolvedValue({ client_id: "web" });

      tokenService.decodeAccessToken
        .calledWith("active_new_access_token")
        .mockResolvedValue({ sub: testActiveUser });

      vaultTimeoutSettingsService.getVaultTimeoutActionByUserId$
        .calledWith(testActiveUser)
        .mockReturnValue(of(VaultTimeoutAction.Lock));

      vaultTimeoutSettingsService.getVaultTimeoutByUserId$
        .calledWith(testActiveUser)
        .mockReturnValue(of(VaultTimeoutStringType.Never));

      tokenService.setTokens
        .calledWith(
          "active_new_access_token",
          VaultTimeoutAction.Lock,
          VaultTimeoutStringType.Never,
          "active_new_refresh_token",
        )
        .mockResolvedValue({ accessToken: "active_new_access_token" });

      // Mock tokens for inactive user (should NOT be used)
      tokenService.getAccessToken
        .calledWith(testInactiveUser)
        .mockResolvedValue("inactive_access_token");

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();
      let callCount = 0;

      nativeFetch.mockImplementation((request) => {
        callCount++;

        // First call: initial request with active user's token returns 401
        if (callCount === 1) {
          expect(request.url).toBe("https://example.com/something");
          expect(request.headers.get("Authorization")).toBe("Bearer active_access_token");

          // After the 401, simulate active user changing
          activeUserId = testInactiveUser;
          accountService.activeAccount$ = of({
            id: testInactiveUser,
            ...mockAccountInfoWith({
              email: "user2@example.com",
              name: "Inactive User",
            }),
          } satisfies ObservedValueOf<AccountService["activeAccount$"]>);

          return Promise.resolve({
            ok: false,
            status: 401,
            json: () => Promise.resolve({ message: "Unauthorized" }),
            headers: new Headers({
              "content-type": "application/json",
            }),
          } satisfies Partial<Response> as Response);
        }

        // Second call: token refresh request for ORIGINAL user (testActiveUser)
        if (callCount === 2 && request.url.includes("identity")) {
          expect(request.url).toContain("identity.example.com");
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                access_token: "active_new_access_token",
                token_type: "Bearer",
                refresh_token: "active_new_refresh_token",
                ...kdfFields,
              }),
          } satisfies Partial<Response> as Response);
        }

        // Third call: retry with ORIGINAL user's refreshed token, NOT the new active user's token
        if (callCount === 3) {
          expect(request.url).toBe("https://example.com/something");
          expect(request.headers.get("Authorization")).toBe("Bearer active_new_access_token");
          // Verify we're NOT using the inactive user's endpoint
          expect(request.url).not.toContain("inactive");
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ data: "success with original user" }),
            headers: new Headers({
              "content-type": "application/json",
            }),
          } satisfies Partial<Response> as Response);
        }

        throw new Error(`Unexpected call #${callCount}: ${request.method} ${request.url}`);
      });

      sut.nativeFetch = nativeFetch;

      // Explicitly pass testActiveUser to ensure the request is for that specific user
      const response = await sut.send("GET", "/something", null, testActiveUser, true, null, null);

      expect(nativeFetch).toHaveBeenCalledTimes(3);
      expect(response).toEqual({ data: "success with original user" });

      // Verify that inactive user's token was never requested
      expect(tokenService.getAccessToken.calledWith(testInactiveUser)).not.toHaveBeenCalled();
    });

    it("throws error when retry also returns 401", async () => {
      environmentService.getEnvironment$.calledWith(testActiveUser).mockReturnValue(
        of({
          getApiUrl: () => "https://example.com",
          getIdentityUrl: () => "https://identity.example.com",
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getAccessToken.calledWith(testActiveUser).mockResolvedValue("access_token");
      // First call (initial request): token doesn't need refresh yet
      // Subsequent calls (after 401): token needs refresh, triggering the refresh flow
      tokenService.tokenNeedsRefresh
        .calledWith(testActiveUser)
        .mockResolvedValueOnce(false)
        .mockResolvedValue(true);

      tokenService.getRefreshToken.calledWith(testActiveUser).mockResolvedValue("refresh_token");

      tokenService.decodeAccessToken
        .calledWith(testActiveUser)
        .mockResolvedValue({ client_id: "web" });

      tokenService.decodeAccessToken
        .calledWith("new_access_token")
        .mockResolvedValue({ sub: testActiveUser });

      vaultTimeoutSettingsService.getVaultTimeoutActionByUserId$
        .calledWith(testActiveUser)
        .mockReturnValue(of(VaultTimeoutAction.Lock));

      vaultTimeoutSettingsService.getVaultTimeoutByUserId$
        .calledWith(testActiveUser)
        .mockReturnValue(of(VaultTimeoutStringType.Never));

      tokenService.setTokens
        .calledWith(
          "new_access_token",
          VaultTimeoutAction.Lock,
          VaultTimeoutStringType.Never,
          "new_refresh_token",
        )
        .mockResolvedValue({ accessToken: "new_access_token" });

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();
      let callCount = 0;

      nativeFetch.mockImplementation((request) => {
        callCount++;

        // First call: initial request with expired token returns 401
        if (callCount === 1) {
          return Promise.resolve({
            ok: false,
            status: 401,
            json: () => Promise.resolve({ message: "Unauthorized" }),
            headers: new Headers({
              "content-type": "application/json",
            }),
          } satisfies Partial<Response> as Response);
        }

        // Second call: token refresh request
        if (callCount === 2 && request.url.includes("identity")) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                access_token: "new_access_token",
                token_type: "Bearer",
                refresh_token: "new_refresh_token",
                ...kdfFields,
              }),
          } satisfies Partial<Response> as Response);
        }

        // Third call: retry with refreshed token still returns 401 (user no longer has permission)
        if (callCount === 3) {
          return Promise.resolve({
            ok: false,
            status: 401,
            json: () => Promise.resolve({ message: "Still Unauthorized" }),
            headers: new Headers({
              "content-type": "application/json",
            }),
          } satisfies Partial<Response> as Response);
        }

        throw new Error("Unexpected call");
      });

      sut.nativeFetch = nativeFetch;

      await expect(
        async () => await sut.send("GET", "/something", null, true, true, null, null),
      ).rejects.toMatchObject({ message: "Still Unauthorized" });

      expect(nativeFetch).toHaveBeenCalledTimes(3);
      expect(logoutCallback).toHaveBeenCalledWith("invalidAccessToken");
    });

    it("handles concurrent requests that both receive 401 and share token refresh", async () => {
      // This test verifies the race condition scenario:
      // 1. Request A starts with valid token
      // 2. Request B starts with valid token
      // 3. Request A gets 401, triggers refresh
      // 4. Request B gets 401 while A is refreshing
      // 5. Request B should wait for A's refresh to complete (via refreshTokenPromise cache)
      // 6. Both requests retry with the new token

      environmentService.getEnvironment$.calledWith(testActiveUser).mockReturnValue(
        of({
          getApiUrl: () => "https://example.com",
          getIdentityUrl: () => "https://identity.example.com",
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getAccessToken.calledWith(testActiveUser).mockResolvedValue("expired_token");

      // First two calls: token doesn't need refresh yet
      // Subsequent calls: token needs refresh
      tokenService.tokenNeedsRefresh
        .calledWith(testActiveUser)
        .mockResolvedValueOnce(false) // Request A initial
        .mockResolvedValueOnce(false) // Request B initial
        .mockResolvedValue(true); // Both retries after 401

      tokenService.getRefreshToken.calledWith(testActiveUser).mockResolvedValue("refresh_token");

      tokenService.decodeAccessToken
        .calledWith(testActiveUser)
        .mockResolvedValue({ client_id: "web" });

      tokenService.decodeAccessToken
        .calledWith("new_access_token")
        .mockResolvedValue({ sub: testActiveUser });

      vaultTimeoutSettingsService.getVaultTimeoutActionByUserId$
        .calledWith(testActiveUser)
        .mockReturnValue(of(VaultTimeoutAction.Lock));

      vaultTimeoutSettingsService.getVaultTimeoutByUserId$
        .calledWith(testActiveUser)
        .mockReturnValue(of(VaultTimeoutStringType.Never));

      tokenService.setTokens
        .calledWith(
          "new_access_token",
          VaultTimeoutAction.Lock,
          VaultTimeoutStringType.Never,
          "new_refresh_token",
        )
        .mockResolvedValue({ accessToken: "new_access_token" });

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();
      let apiRequestCount = 0;
      let refreshRequestCount = 0;

      nativeFetch.mockImplementation((request) => {
        if (request.url.includes("identity")) {
          refreshRequestCount++;
          // Simulate slow token refresh to expose race condition
          return new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  ok: true,
                  status: 200,
                  json: () =>
                    Promise.resolve({
                      access_token: "new_access_token",
                      token_type: "Bearer",
                      refresh_token: "new_refresh_token",
                      Kdf: 0,
                      KdfIterations: 600_000,
                    }),
                } satisfies Partial<Response> as Response),
              100,
            ),
          );
        }

        apiRequestCount++;
        const currentCall = apiRequestCount;

        // First two calls (Request A and B initial attempts): both return 401
        if (currentCall === 1 || currentCall === 2) {
          return Promise.resolve({
            ok: false,
            status: 401,
            json: () => Promise.resolve({ message: "Unauthorized" }),
            headers: new Headers({
              "content-type": "application/json",
            }),
          } satisfies Partial<Response> as Response);
        }

        // Third and fourth calls (retries after refresh): both succeed
        if (currentCall === 3 || currentCall === 4) {
          expect(request.headers.get("Authorization")).toBe("Bearer new_access_token");
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ data: `success-${currentCall}` }),
            headers: new Headers({
              "content-type": "application/json",
            }),
          } satisfies Partial<Response> as Response);
        }

        throw new Error(`Unexpected API call #${currentCall}: ${request.method} ${request.url}`);
      });

      sut.nativeFetch = nativeFetch;

      // Make two concurrent requests
      const [responseA, responseB] = await Promise.all([
        sut.send("GET", "/endpoint-a", null, testActiveUser, true, null, null),
        sut.send("GET", "/endpoint-b", null, testActiveUser, true, null, null),
      ]);

      // Both requests should succeed
      expect(responseA).toMatchObject({ data: expect.stringContaining("success") });
      expect(responseB).toMatchObject({ data: expect.stringContaining("success") });

      // Verify only ONE token refresh was made (they shared the refresh)
      expect(refreshRequestCount).toBe(1);

      // Verify the total number of API requests: 2 initial + 2 retries = 4
      expect(apiRequestCount).toBe(4);

      // Verify setTokens was only called once
      expect(tokenService.setTokens).toHaveBeenCalledTimes(1);
    });
  });

  describe("When 403 Forbidden response is received from API request", () => {
    it("logs out the authenticated user", async () => {
      environmentService.getEnvironment$.calledWith(testActiveUser).mockReturnValue(
        of({
          getApiUrl: () => "https://example.com",
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getAccessToken.calledWith(testActiveUser).mockResolvedValue("valid_token");
      tokenService.tokenNeedsRefresh.calledWith(testActiveUser).mockResolvedValue(false);

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();

      nativeFetch.mockImplementation((request) => {
        return Promise.resolve({
          ok: false,
          status: 403,
          json: () => Promise.resolve({ message: "Forbidden" }),
          headers: new Headers({
            "content-type": "application/json",
          }),
        } satisfies Partial<Response> as Response);
      });

      sut.nativeFetch = nativeFetch;

      await expect(
        async () => await sut.send("GET", "/something", null, true, true, null, null),
      ).rejects.toMatchObject({ message: "Forbidden" });

      expect(logoutCallback).toHaveBeenCalledWith("invalidAccessToken");
    });

    it("does not attempt to log out unauthenticated user", async () => {
      environmentService.environment$ = of({
        getApiUrl: () => "https://example.com",
      } satisfies Partial<Environment> as Environment);

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();

      nativeFetch.mockImplementation((request) => {
        return Promise.resolve({
          ok: false,
          status: 403,
          json: () => Promise.resolve({ message: "Forbidden" }),
          headers: new Headers({
            "content-type": "application/json",
          }),
        } satisfies Partial<Response> as Response);
      });

      sut.nativeFetch = nativeFetch;

      await expect(
        async () => await sut.send("GET", "/something", null, false, true, null, null),
      ).rejects.toMatchObject({ message: "Forbidden" });

      expect(logoutCallback).not.toHaveBeenCalled();
    });
  });

  describe("fetch", () => {
    it("does not execute any middlewares when none are registered", async () => {
      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();
      nativeFetch.mockResolvedValue({
        ok: true,
        status: 200,
      } satisfies Partial<Response> as Response);
      sut.nativeFetch = nativeFetch;

      const request = {
        url: "https://example.com/api",
        method: "POST",
        headers: { set: jest.fn() },
      } as unknown as Request;
      await sut.fetch(request);

      expect(nativeFetch).toHaveBeenCalledTimes(1);
    });

    it("executes a registered middleware before sending the request", async () => {
      const middleware = jest.fn<Promise<Response>, [Request, (req: Request) => Promise<Response>]>(
        async (req, next) => next(req),
      );
      sut.addMiddleware(middleware);

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();
      nativeFetch.mockResolvedValue({
        ok: true,
        status: 200,
      } satisfies Partial<Response> as Response);
      sut.nativeFetch = nativeFetch;

      const request = {
        url: "https://example.com/api",
        method: "POST",
        headers: { set: jest.fn() },
      } as unknown as Request;
      await sut.fetch(request);

      expect(middleware).toHaveBeenCalledTimes(1);
      expect(middleware).toHaveBeenCalledWith(request, expect.any(Function));
      expect(nativeFetch).toHaveBeenCalledTimes(1);
    });

    it("executes all registered middlewares before sending the request", async () => {
      const callOrder: number[] = [];
      const middleware1 = jest
        .fn<Promise<Response>, [Request, (req: Request) => Promise<Response>]>()
        .mockImplementation(async (req, next) => {
          callOrder.push(1);
          return next(req);
        });
      const middleware2 = jest
        .fn<Promise<Response>, [Request, (req: Request) => Promise<Response>]>()
        .mockImplementation(async (req, next) => {
          callOrder.push(2);
          return next(req);
        });
      sut.addMiddleware(middleware1);
      sut.addMiddleware(middleware2);

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>();
      nativeFetch.mockResolvedValue({
        ok: true,
        status: 200,
      } satisfies Partial<Response> as Response);
      sut.nativeFetch = nativeFetch;

      const request = {
        url: "https://example.com/api",
        method: "POST",
        headers: { set: jest.fn() },
      } as unknown as Request;
      await sut.fetch(request);

      expect(middleware1).toHaveBeenCalledTimes(1);
      expect(middleware2).toHaveBeenCalledTimes(1);
      expect(nativeFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("refreshAccessToken", () => {
    const userId = testActiveUser;
    const refreshTokenValue = "refresh_token_value";
    const newAccessToken = "new_access_token";
    const newRefreshToken = "new_refresh_token";
    const refreshedAccessToken = "refreshed_access_token";

    beforeEach(() => {
      environmentService.getEnvironment$.calledWith(userId).mockReturnValue(
        of({
          getIdentityUrl: () => "https://identity.example.com",
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getRefreshToken.calledWith(userId).mockResolvedValue(refreshTokenValue);

      tokenService.decodeAccessToken
        .calledWith(userId)
        .mockResolvedValue({ client_id: "web" } as any);

      tokenService.decodeAccessToken
        .calledWith(newAccessToken)
        .mockResolvedValue({ sub: userId } as any);

      vaultTimeoutSettingsService.getVaultTimeoutActionByUserId$
        .calledWith(userId)
        .mockReturnValue(of(VaultTimeoutAction.Lock));

      vaultTimeoutSettingsService.getVaultTimeoutByUserId$
        .calledWith(userId)
        .mockReturnValue(of(VaultTimeoutStringType.Never));

      tokenService.setTokens.mockResolvedValue({ accessToken: refreshedAccessToken } as any);
    });

    it("returns new access token on success", async () => {
      sut.nativeFetch = jest.fn().mockResolvedValue({
        status: 200,
        json: () =>
          Promise.resolve({
            access_token: newAccessToken,
            token_type: "Bearer",
            refresh_token: newRefreshToken,
          }),
      } satisfies Partial<Response> as Response);

      const result = await (sut as any).refreshAccessToken(userId);

      expect(result).toEqual(refreshedAccessToken);
      expect(tokenService.setTokens).toHaveBeenCalledWith(
        newAccessToken,
        VaultTimeoutAction.Lock,
        VaultTimeoutStringType.Never,
        newRefreshToken,
      );
    });

    it("does not crash when server includes KDF fields (PM-35246 regression)", async () => {
      sut.nativeFetch = jest.fn().mockResolvedValue({
        status: 200,
        json: () =>
          Promise.resolve({
            access_token: newAccessToken,
            token_type: "Bearer",
            refresh_token: newRefreshToken,
            ...kdfFields,
          }),
      } satisfies Partial<Response> as Response);

      await expect((sut as any).refreshAccessToken(userId)).resolves.toEqual(refreshedAccessToken);
    });

    it("handles missing refresh_token in response", async () => {
      sut.nativeFetch = jest.fn().mockResolvedValue({
        status: 200,
        json: () =>
          Promise.resolve({
            access_token: newAccessToken,
            token_type: "Bearer",
          }),
      } satisfies Partial<Response> as Response);

      await (sut as any).refreshAccessToken(userId);

      expect(tokenService.setTokens).toHaveBeenCalledWith(
        newAccessToken,
        VaultTimeoutAction.Lock,
        VaultTimeoutStringType.Never,
        undefined,
      );
    });

    it("rejects on non-200 response", async () => {
      sut.nativeFetch = jest.fn().mockResolvedValue({
        status: 400,
        headers: new Headers(),
      } satisfies Partial<Response> as Response);

      await expect((sut as any).refreshAccessToken(userId)).rejects.toBeInstanceOf(ErrorResponse);
    });
  });

  describe("getSync", () => {
    it.each([
      ["the given user", testInactiveUser, testInactiveUser],
      ["the active user when no user is given", undefined, true],
    ])("sends the request as %s", async (_, userId, expectedAuth) => {
      const send = jest.spyOn(sut, "send").mockResolvedValue({});

      await sut.getSync(userId);

      expect(send).toHaveBeenCalledWith(
        "GET",
        expect.stringContaining("/sync"),
        null,
        expectedAuth,
        true,
      );
    });
  });

  describe("getAccountRevisionDate", () => {
    it.each([
      ["the given user", testInactiveUser, testInactiveUser],
      ["the active user when no user is given", undefined, true],
    ])("sends the request as %s", async (_, userId, expectedAuth) => {
      const send = jest.spyOn(sut, "send").mockResolvedValue(1);

      await sut.getAccountRevisionDate(userId);

      expect(send).toHaveBeenCalledWith("GET", "/accounts/revision-date", null, expectedAuth, true);
    });
  });

  describe("postEventsCollect", () => {
    beforeEach(() => {
      environmentService.environment$ = of({
        getEventsUrl: () => "https://example.com",
      } satisfies Partial<Environment> as Environment);

      environmentService.getEnvironment$.mockReturnValue(
        of({
          getEventsUrl: () => "https://example.com",
        } satisfies Partial<Environment> as Environment),
      );
    });

    it("returns all failed events", async () => {
      sut.nativeFetch = jest
        .fn()
        .mockResolvedValueOnce({
          status: 200,
        })
        .mockResolvedValue({
          status: 500,
        });
      // create events
      const events = [...Array(1000).keys()].map((i) => {
        return {
          type: EventType.Cipher_ClientAutofilled,
          cipherId: newGuid(),
          date: new Date().toISOString(),
          organizationId: newGuid(),
        } as EventRequest;
      });
      await expect(sut.postEventsCollect(events)).resolves.toEqual(
        events.slice(EventUploadBatchSize),
      );
    });
  });

  describe("postAttachmentFile", () => {
    const uploadOptions: UploadOptions = { onProgress: jest.fn() };

    beforeAll(() => {
      // jsdom doesn't ship Request
      (globalThis as any).Request = class {
        constructor(
          public url: string,
          public init?: unknown,
        ) {}
      };
    });

    afterAll(() => {
      delete (globalThis as any).Request;
    });

    beforeEach(() => {
      environmentService.getEnvironment$.calledWith(testActiveUser).mockReturnValue(
        of({
          getApiUrl: () => "https://example.com",
        } satisfies Partial<Environment> as Environment),
      );

      tokenService.getAccessToken.calledWith(testActiveUser).mockResolvedValue("access_token");
      tokenService.tokenNeedsRefresh.calledWith(testActiveUser).mockResolvedValue(false);
    });

    it("throws InsecureUrlNotAllowedError when onProgress is set and the API URL is not https", async () => {
      environmentService.getEnvironment$.calledWith(testActiveUser).mockReturnValue(
        of({
          getApiUrl: () => "http://example.com",
        } satisfies Partial<Environment> as Environment),
      );

      const nativeXMLHttpRequest = jest.fn();
      sut.nativeXMLHttpRequest = nativeXMLHttpRequest;

      await expect(
        sut.postAttachmentFile("cipher-id", "attachment-id", new FormData(), uploadOptions),
      ).rejects.toThrow(InsecureUrlNotAllowedError);

      expect(nativeXMLHttpRequest).not.toHaveBeenCalled();
    });

    it("throws when the progress-reporting XHR upload returns a non-success status", async () => {
      const nativeXMLHttpRequest = jest.fn().mockResolvedValue({
        status: 400,
        json: () => Promise.resolve({ message: "Attachment too large" }),
        headers: new Headers({
          "content-type": "application/json",
        }),
      } satisfies Partial<Response> as Response);
      sut.nativeXMLHttpRequest = nativeXMLHttpRequest;

      await expect(
        sut.postAttachmentFile("cipher-id", "attachment-id", new FormData(), uploadOptions),
      ).rejects.toMatchObject({ message: "Attachment too large" });
    });

    it("returns the response when the progress-reporting XHR upload succeeds", async () => {
      const response = {
        status: 201,
      } satisfies Partial<Response> as Response;
      const nativeXMLHttpRequest = jest.fn().mockResolvedValue(response);
      sut.nativeXMLHttpRequest = nativeXMLHttpRequest;

      await expect(
        sut.postAttachmentFile("cipher-id", "attachment-id", new FormData(), uploadOptions),
      ).resolves.toBe(response);
    });

    it("falls back to send() (which already throws on failure) when no onProgress callback is given", async () => {
      const nativeXMLHttpRequest = jest.fn();
      sut.nativeXMLHttpRequest = nativeXMLHttpRequest;

      const nativeFetch = jest.fn<Promise<Response>, [request: Request]>().mockResolvedValue({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ message: "Attachment too large" }),
        headers: new Headers({
          "content-type": "application/json",
        }),
      } satisfies Partial<Response> as Response);
      sut.nativeFetch = nativeFetch;

      await expect(
        sut.postAttachmentFile("cipher-id", "attachment-id", new FormData()),
      ).rejects.toMatchObject({ message: "Attachment too large" });

      expect(nativeXMLHttpRequest).not.toHaveBeenCalled();
    });
  });

  describe("nativeXMLHttpRequest", () => {
    const originalXMLHttpRequest = globalThis.XMLHttpRequest;

    beforeAll(() => {
      // jsdom doesn't ship Response
      (globalThis as any).Response = class {
        constructor(
          public body: unknown,
          public init: { status: number; headers: Headers },
        ) {}
        get status() {
          return this.init.status;
        }
        get headers() {
          return this.init.headers;
        }
      };
    });

    afterAll(() => {
      delete (globalThis as any).Response;
    });

    afterEach(() => {
      globalThis.XMLHttpRequest = originalXMLHttpRequest;
    });

    function stubXhr(status: number, responseHeaders: string, body: string) {
      class FakeXhr {
        responseType = "";
        response: ArrayBuffer;
        status = status;
        upload = {} as XMLHttpRequestUpload;
        onload: () => void;
        onerror: () => void;
        open = jest.fn();
        setRequestHeader = jest.fn();
        getAllResponseHeaders = () => responseHeaders;
        send = () => {
          this.response = new TextEncoder().encode(body).buffer as ArrayBuffer;
          this.onload();
        };
      }
      globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
    }

    const request = {
      method: "POST",
      url: "https://example.com/upload",
      headers: new Headers(),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    } satisfies Partial<Request> as Request;

    it("propagates the XHR response headers onto the returned Response", async () => {
      stubXhr(400, "Content-Type: application/json\r\nX-Custom: a:b\r\n", "{}");

      const response = await sut.nativeXMLHttpRequest(request, jest.fn());

      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(response.headers.get("x-custom")).toBe("a:b");
    });

    it("resolves with empty headers when the XHR exposes none", async () => {
      stubXhr(201, "", "");

      const response = await sut.nativeXMLHttpRequest(request, jest.fn());

      expect(response.status).toBe(201);
      expect(response.headers.get("content-type")).toBeNull();
    });
  });
});
