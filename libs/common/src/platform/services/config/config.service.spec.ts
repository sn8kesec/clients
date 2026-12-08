/**
 * need to update test environment so structuredClone works appropriately
 * @jest-environment ../../libs/shared/test.environment.ts
 */

import { matches, mock } from "jest-mock-extended";
import { BehaviorSubject, Subject, bufferCount, firstValueFrom, map, of, throwError } from "rxjs";

import {
  FakeGlobalState,
  FakeSingleUserState,
  FakeStateProvider,
  mockAccountInfoWith,
  mockAccountServiceWith,
} from "../../../../spec";
import { Matrix } from "../../../../spec/matrix";
import { subscribeTo } from "../../../../spec/observable-tracker";
import { AuthService } from "../../../auth/abstractions/auth.service";
import { AuthenticationStatus } from "../../../auth/enums/authentication-status";
import { AllowedFeatureFlagTypes, FeatureFlag } from "../../../enums/feature-flag.enum";
import { UserId } from "../../../types/guid";
import { ConfigApiServiceAbstraction } from "../../abstractions/config/config-api.service.abstraction";
import { ServerConfig } from "../../abstractions/config/server-config";
import { Environment, EnvironmentService } from "../../abstractions/environment.service";
import { LogService } from "../../abstractions/log.service";
import { SdkService } from "../../abstractions/sdk/sdk.service";
import { Utils } from "../../misc/utils";
import { ServerConfigData } from "../../models/data/server-config.data";
import {
  EnvironmentServerConfigResponse,
  ServerConfigResponse,
  ThirdPartyServerConfigResponse,
} from "../../models/response/server-config.response";

import {
  ApiUrl,
  DefaultConfigService,
  RETRIEVAL_INTERVAL,
  GLOBAL_FEATURE_FLAG_OVERRIDES,
  GLOBAL_SERVER_CONFIGURATIONS,
  USER_SERVER_CONFIG,
  SLOW_EMISSION_GUARD,
  toSdkFeatureFlags,
} from "./default-config.service";

describe("ConfigService", () => {
  const configApiService = mock<ConfigApiServiceAbstraction>();
  const environmentService = mock<EnvironmentService>();
  const logService = mock<LogService>();
  const authService = mock<AuthService>();
  const sdkService = mock<SdkService>();
  let stateProvider: FakeStateProvider;
  let globalState: FakeGlobalState<Record<ApiUrl, ServerConfig>>;
  let userState: FakeSingleUserState<ServerConfig>;
  const activeApiUrl = apiUrl(0);
  const userId = "userId" as UserId;
  const accountService = mockAccountServiceWith(userId);
  const tooOld = new Date(Date.now() - 1.1 * RETRIEVAL_INTERVAL);

  beforeEach(() => {
    authService.authStatusFor$.mockReturnValue(of(AuthenticationStatus.Unlocked));
    stateProvider = new FakeStateProvider(accountService);
    globalState = stateProvider.global.getFake(GLOBAL_SERVER_CONFIGURATIONS);
    userState = stateProvider.singleUser.getFake(userId, USER_SERVER_CONFIG);
  });

  afterEach(() => {
    jest.resetAllMocks();
  });

  describe.each([null, userId])("active user: %s", (activeUserId) => {
    let sut: DefaultConfigService;

    const environmentSubject = new BehaviorSubject(environmentFactory(activeApiUrl));

    beforeAll(async () => {
      await accountService.switchAccount(activeUserId);
    });

    beforeEach(() => {
      Matrix.autoMockMethod(environmentService.getEnvironment$, () => environmentSubject);
      environmentService.globalEnvironment$ = environmentSubject;
      sut = new DefaultConfigService(
        configApiService,
        environmentService,
        logService,
        stateProvider,
        authService,
        sdkService,
        accountService,
      );
    });

    describe("serverConfig$", () => {
      it.each([{}, null])("handles null stored state", async (globalTestState) => {
        globalState.stateSubject.next(globalTestState);
        userState.nextState(null);
        await expect(firstValueFrom(sut.serverConfig$)).resolves.not.toThrow();
      });

      describe.each(["stale", "missing"])("%s config", (configStateDescription) => {
        const userStored =
          configStateDescription === "missing"
            ? null
            : serverConfigFactory(activeApiUrl + userId, tooOld);
        const globalStored =
          configStateDescription === "missing"
            ? {
                [activeApiUrl]: null,
              }
            : {
                [activeApiUrl]: serverConfigFactory(activeApiUrl, tooOld),
                [activeApiUrl + "0"]: serverConfigFactory(activeApiUrl + userId, tooOld),
              };

        beforeEach(() => {
          globalState.stateSubject.next(globalStored);
          userState.nextState(userStored);
        });

        describe("fail to fetch", () => {
          beforeEach(() => {
            configApiService.get.mockRejectedValue(new Error("Unable to fetch"));
          });

          it("uses storage as fallback", async () => {
            const actual = await firstValueFrom(sut.serverConfig$);
            expect(actual).toEqual(activeUserId ? userStored : globalStored[activeApiUrl]);
            expect(configApiService.get).toHaveBeenCalledTimes(1);
          });

          it("does not error out when fetch fails", async () => {
            await expect(firstValueFrom(sut.serverConfig$)).resolves.not.toThrow();
            expect(configApiService.get).toHaveBeenCalledTimes(1);
          });

          it("logs an error when unable to fetch", async () => {
            await firstValueFrom(sut.serverConfig$);

            expect(logService.error).toHaveBeenCalledWith(
              `Unable to fetch ServerConfig from ${activeApiUrl}`,
              matches<Error>((e) => e.message === "Unable to fetch"),
            );
          });
        });

        describe("fetch success", () => {
          const response = serverConfigResponseFactory();
          const newConfig = new ServerConfig(new ServerConfigData(response), activeApiUrl);

          beforeEach(() => {
            configApiService.get.mockResolvedValue(response);
          });

          it("should be a new config", async () => {
            expect(newConfig).not.toEqual(activeUserId ? userStored : globalStored[activeApiUrl]);
          });

          it("fetches config from server when it's older than an hour", async () => {
            await firstValueFrom(sut.serverConfig$);

            expect(configApiService.get).toHaveBeenCalledTimes(1);
          });

          it("returns the updated config", async () => {
            const actual = await firstValueFrom(sut.serverConfig$);

            // This is the time the response is converted to a config
            expect(actual.utcDate).toAlmostEqual(newConfig.utcDate, 1000);
            delete actual.utcDate;
            delete newConfig.utcDate;

            expect(actual).toEqual({
              ...newConfig,
              requestStartedAt: expect.any(Number),
              requestClientInstanceId: expect.any(String),
            });
          });

          describe("feature flag push", () => {
            beforeEach(() => {
              configApiService.get.mockResolvedValue(
                serverConfigResponseFactory(undefined, undefined, {
                  boolFlag: true,
                  otherBoolFlag: false,
                  stringFlag: "on",
                }),
              );
            });

            if (activeUserId == null) {
              it("does not push flags for a global renewal", async () => {
                await firstValueFrom(sut.serverConfig$);

                expect(sdkService.setFlags).not.toHaveBeenCalled();
              });
            } else {
              it("pushes the fetched boolean flags to the SDK", async () => {
                await firstValueFrom(sut.serverConfig$);

                expect(sdkService.setFlags).toHaveBeenCalledTimes(1);
                expect(sdkService.setFlags).toHaveBeenCalledWith(
                  activeUserId,
                  new Map([
                    ["boolFlag", true],
                    ["otherBoolFlag", false],
                  ]),
                );
              });

              it("awaits the push before writing the user config", async () => {
                const events: string[] = [];
                sdkService.setFlags.mockImplementation(async () => {
                  await Promise.resolve();
                  events.push("setFlags resolved");
                });
                const originalUpdate = userState.update.bind(userState);
                const updateSpy = jest
                  .spyOn(userState, "update")
                  .mockImplementation(async (configureState, options) => {
                    events.push("updateUserConfig");
                    return originalUpdate(configureState, options);
                  });

                await firstValueFrom(sut.serverConfig$);

                expect(updateSpy).toHaveBeenCalledTimes(1);
                expect(events).toEqual(["setFlags resolved", "updateUserConfig"]);
              });

              it("completes the push before the renewed config is observable", async () => {
                const emissions: ServerConfig[] = [];
                const subscription = sut.serverConfig$.subscribe((config) =>
                  emissions.push(config),
                );
                let emissionsDuringPush: number | undefined;
                sdkService.setFlags.mockImplementation(async () => {
                  emissionsDuringPush = emissions.length;
                });

                await firstValueFrom(sut.serverConfig$);
                subscription.unsubscribe();

                // Any config read on the push path would wait for an emission that only
                // happens after the push resolves.
                expect(emissionsDuringPush).toBe(0);
                expect(emissions.length).toBeGreaterThan(0);
              });
            }
          });

          describe("serverCommunicationConfig$", () => {
            it("emits direct bootstrap config when response has no communication config", async () => {
              await firstValueFrom(sut.serverConfig$);

              const result = await firstValueFrom(sut.serverCommunicationConfig$);

              expect(result).toEqual({ bootstrap: { type: "direct" } });
            });

            it("emits ssoCookieVendor config when response includes ssoCookieVendor bootstrap", async () => {
              const ssoResponse = serverConfigResponseFactory("hash", {
                type: "ssoCookieVendor",
                idpLoginUrl: "https://idp.example.com",
                cookieName: "auth_token",
                cookieDomain: ".example.com",
              });
              configApiService.get.mockResolvedValue(ssoResponse);

              await firstValueFrom(sut.serverConfig$);

              const result = await firstValueFrom(sut.serverCommunicationConfig$);

              expect(result).toEqual({
                bootstrap: {
                  type: "ssoCookieVendor",
                  idpLoginUrl: "https://idp.example.com",
                  cookieName: "auth_token",
                  cookieDomain: ".example.com",
                  vaultUrl: "vault.example.com",
                  cookieValue: undefined,
                },
              });
            });

            it("emits direct bootstrap config when ssoCookieVendor bootstrap has no vault URL", async () => {
              const ssoResponse = serverConfigResponseFactory("hash", {
                type: "ssoCookieVendor",
                idpLoginUrl: "https://idp.example.com",
                cookieName: "auth_token",
                cookieDomain: ".example.com",
              });
              // Remove the environment field so vaultUrl will be undefined
              ssoResponse.environment = undefined as any;
              configApiService.get.mockResolvedValue(ssoResponse);

              await firstValueFrom(sut.serverConfig$);

              const result = await firstValueFrom(sut.serverCommunicationConfig$);

              expect(result).toEqual({ bootstrap: { type: "direct" } });
            });
          });
        });
      });

      describe("fresh configuration", () => {
        const userStored = serverConfigFactory(activeApiUrl + userId);
        const globalStored = {
          [activeApiUrl]: serverConfigFactory(activeApiUrl),
        };
        beforeEach(() => {
          globalState.stateSubject.next(globalStored);
          userState.nextState(userStored);
          Matrix.autoMockMethod(environmentService.getEnvironment$, () => environmentSubject);
        });
        it("does not fetch from server", async () => {
          await firstValueFrom(sut.serverConfig$);

          expect(configApiService.get).not.toHaveBeenCalled();
        });

        it("uses stored value", async () => {
          const actual = await firstValueFrom(sut.serverConfig$);
          expect(actual).toEqual(activeUserId ? userStored : globalStored[activeApiUrl]);
        });
      });
    });
  });

  it("gets global config when there is an locked active user", async () => {
    await accountService.switchAccount(userId);
    environmentService.globalEnvironment$ = of(environmentFactory(activeApiUrl));

    globalState.stateSubject.next({
      [activeApiUrl]: serverConfigFactory(activeApiUrl + "global"),
    });
    userState.nextState(serverConfigFactory(userId));

    const sut = new DefaultConfigService(
      configApiService,
      environmentService,
      logService,
      stateProvider,
      mock<AuthService>({
        authStatusFor$: () => of(AuthenticationStatus.Locked),
      }),
      sdkService,
      accountService,
    );

    const config = await firstValueFrom(sut.serverConfig$);

    expect(config.gitHash).toEqual(activeApiUrl + "global");
  });

  describe("environment change", () => {
    let sut: DefaultConfigService;
    let environmentSubject: Subject<Environment>;

    beforeAll(async () => {
      // updating environment with an active account is undefined behavior
      await accountService.switchAccount(null);
    });

    beforeEach(() => {
      environmentSubject = new Subject<Environment>();
      environmentService.globalEnvironment$ = environmentSubject;
      Matrix.autoMockMethod(environmentService.getEnvironment$, () => environmentSubject);
      sut = new DefaultConfigService(
        configApiService,
        environmentService,
        logService,
        stateProvider,
        authService,
        sdkService,
        accountService,
      );
    });

    describe("serverConfig$", () => {
      it("emits a new config when the environment changes", async () => {
        const globalStored = {
          [apiUrl(0)]: serverConfigFactory(apiUrl(0)),
          [apiUrl(1)]: serverConfigFactory(apiUrl(1)),
        };
        globalState.stateSubject.next(globalStored);

        const spy = subscribeTo(sut.serverConfig$);

        environmentSubject.next(environmentFactory(apiUrl(0)));
        environmentSubject.next(environmentFactory(apiUrl(1)));

        const expected = [globalStored[apiUrl(0)], globalStored[apiUrl(1)]];

        const actual = await spy.pauseUntilReceived(2);
        expect(actual.length).toBe(2);

        // validate dates this is done separately because the dates are created when ServerConfig is initialized
        expect(actual[0].utcDate).toAlmostEqual(expected[0].utcDate, 1000);
        expect(actual[1].utcDate).toAlmostEqual(expected[1].utcDate, 1000);
        delete actual[0].utcDate;
        delete actual[1].utcDate;
        delete expected[0].utcDate;
        delete expected[1].utcDate;

        expect(actual).toEqual(expected);
        spy.unsubscribe();
      });
    });
  });

  describe("getActiveUserFeatureFlags$", () => {
    const otherUserId = "other-user" as UserId;
    const rollout = FeatureFlag.WindowsDesktopAutotype;
    const sessionId = "initial-sign-in";
    let sut: DefaultConfigService;
    let activeEnvironment: BehaviorSubject<Environment>;

    function response(enabled: boolean) {
      return serverConfigResponseFactory(undefined, undefined, { [rollout]: enabled });
    }

    function savedRollout(enabled: boolean, requestStartedAt = tooOld.getTime()) {
      const config = new ServerConfig(
        new ServerConfigData(response(enabled)),
        activeApiUrl,
        sessionId,
        requestStartedAt,
      );
      config.utcDate = tooOld;
      return config;
    }

    function observeRollout(id: UserId) {
      return subscribeTo(
        sut
          .getActiveUserFeatureFlags$([rollout], id)
          .pipe(map((flags) => flags?.[rollout] ?? null)),
      );
    }

    beforeEach(async () => {
      jest.useFakeTimers();
      await accountService.addAccount(userId, mockAccountInfoWith({ sessionId }));
      await accountService.addAccount(otherUserId, mockAccountInfoWith({ name: "Other" }));
      await accountService.switchAccount(userId);
      authService.authStatusFor$.mockReturnValue(
        new BehaviorSubject(AuthenticationStatus.Unlocked),
      );
      environmentService.globalEnvironment$ = of(environmentFactory(activeApiUrl));
      activeEnvironment = new BehaviorSubject(environmentFactory(activeApiUrl));
      environmentService.getEnvironment$.mockImplementation((id) =>
        id === otherUserId ? of(environmentFactory(apiUrl(1))) : activeEnvironment,
      );
      sut = new DefaultConfigService(
        configApiService,
        environmentService,
        logService,
        stateProvider,
        authService,
        sdkService,
        accountService,
      );
    });

    afterEach(async () => {
      await accountService.addAccount(userId, mockAccountInfoWith());
      await accountService.switchAccount(userId);
      jest.useRealTimers();
    });

    it("waits for a prompt server denial even with a cached approval and shares the request", async () => {
      userState.nextState(savedRollout(true));
      configApiService.get.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve(response(false)), SLOW_EMISSION_GUARD - 1),
          ),
      );
      const rolloutValue = observeRollout(userId);
      const otherSubscriber = observeRollout(userId);

      expect(rolloutValue.emissions).toEqual([null]);
      expect(configApiService.get).toHaveBeenCalledTimes(1);
      expect(configApiService.get).toHaveBeenCalledWith(userId, activeApiUrl, sessionId);

      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD);
      expect(rolloutValue.emissions).toEqual([null, false]);
      expect(otherSubscriber.emissions).toEqual([null, false]);
      expect(sdkService.setFlags).not.toHaveBeenCalled();
      rolloutValue.unsubscribe();
      otherSubscriber.unsubscribe();
    });

    it.each(["slow", "failed"])(
      "ignores an older late cache write when the response is %s",
      async (refresh) => {
        userState.nextState(savedRollout(false));
        if (refresh === "failed") {
          configApiService.get.mockRejectedValue(new Error("offline"));
        } else {
          configApiService.get.mockImplementation(
            () =>
              new Promise((resolve) =>
                setTimeout(() => resolve(response(true)), SLOW_EMISSION_GUARD + 1),
              ),
          );
        }
        const value = observeRollout(userId);

        // The later disk write was fetched by an earlier request.
        userState.nextState(savedRollout(true, tooOld.getTime() - 1));
        if (refresh === "slow") {
          await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD - 1);
          expect(value.emissions).toEqual([null]);
        }
        await jest.advanceTimersByTimeAsync(1);
        expect(value.emissions).toEqual([null, false]);

        if (refresh === "slow") {
          await jest.advanceTimersByTimeAsync(1);
          expect(value.emissions).toEqual([null, false, true]);
        }
        value.unsubscribe();
      },
    );

    it("ignores a persisted approval stamped later than the current clock", async () => {
      // A clock moved back across a restart leaves the cached stamp in the future.
      userState.nextState(savedRollout(true, Date.now() + RETRIEVAL_INTERVAL));
      configApiService.get.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve(response(false)), SLOW_EMISSION_GUARD + 1),
          ),
      );
      const value = observeRollout(userId);

      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD);
      expect(value.emissions).not.toContain(true);
      await jest.advanceTimersByTimeAsync(1);

      expect(value.emissions.at(-1)).toBe(false);
      expect(value.emissions).not.toContain(true);
      value.unsubscribe();
    });

    it("replaces a cached approval observed after its timestamp with the in-flight denial", async () => {
      const approval = savedRollout(true, Date.now() + 1);
      configApiService.get.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve(response(false)), SLOW_EMISSION_GUARD + 1),
          ),
      );
      const result = observeRollout(userId);

      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD - 1);
      userState.nextState(approval);
      expect(result.emissions).toEqual([null]);
      await jest.advanceTimersByTimeAsync(1);
      expect(result.emissions).toEqual([null, true]);

      await jest.advanceTimersByTimeAsync(1);
      result.unsubscribe();
      expect(result.emissions).toEqual([null, true, false]);
    });

    it("keeps a live denial when a pre-restart approval arrives after the response", async () => {
      const approval = savedRollout(true, Date.now() + RETRIEVAL_INTERVAL);
      configApiService.get
        .mockResolvedValueOnce(response(false))
        .mockImplementationOnce(() => new Promise(() => {}));
      const result = observeRollout(userId);
      await jest.advanceTimersByTimeAsync(0);
      expect(result.emissions).toEqual([null, false]);

      userState.nextState(approval);
      await jest.advanceTimersByTimeAsync(RETRIEVAL_INTERVAL + SLOW_EMISSION_GUARD);

      result.unsubscribe();
      expect(result.emissions).toEqual([null, false, null, false]);
    });

    it("ignores an earlier activation's response and late cache write after switching away and back", async () => {
      userState.nextState(savedRollout(true));
      configApiService.get
        .mockImplementationOnce(
          () =>
            new Promise((resolve) =>
              setTimeout(() => resolve(response(true)), SLOW_EMISSION_GUARD),
            ),
        )
        .mockResolvedValueOnce(response(true))
        .mockResolvedValueOnce(response(false));
      const first = observeRollout(userId);
      const other = observeRollout(otherUserId);

      await accountService.switchAccount(otherUserId);
      await jest.advanceTimersByTimeAsync(0);
      expect(first.emissions).toEqual([null]);
      expect(other.emissions).toEqual([null, true]);

      await accountService.switchAccount(userId);
      userState.nextState(savedRollout(true));
      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD);

      expect(first.emissions).toEqual([null, false]);
      expect(other.emissions).toEqual([null, true, null]);
      first.unsubscribe();
      other.unsubscribe();
    });

    it.each(["prompt", "slow"])(
      "resolves a %s rollout refresh despite a stalled legacy write",
      async (refresh) => {
        userState.nextState(savedRollout(true));
        configApiService.get
          .mockResolvedValueOnce(response(true))
          .mockImplementationOnce(
            () =>
              new Promise((resolve) =>
                setTimeout(
                  () => resolve(response(false)),
                  refresh === "prompt" ? 1 : SLOW_EMISSION_GUARD + 1,
                ),
              ),
          );
        let finishLegacyWrite: () => void;
        sdkService.setFlags.mockReturnValue(
          new Promise<void>((resolve) => (finishLegacyWrite = resolve)),
        );
        const legacy = subscribeTo(sut.serverConfig$);
        await jest.advanceTimersByTimeAsync(0);
        expect(sdkService.setFlags).toHaveBeenCalledTimes(1);
        expect(legacy.emissions).toEqual([]);

        const scoped = observeRollout(userId);
        await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD);
        const atDeadline = refresh === "prompt" ? [null, false] : [null, true];
        expect(scoped.emissions).toEqual(atDeadline);

        await jest.advanceTimersByTimeAsync(1);
        finishLegacyWrite();
        await jest.advanceTimersByTimeAsync(0);
        expect(scoped.emissions).toEqual(
          refresh === "prompt" ? [null, false] : [null, true, false],
        );
        scoped.unsubscribe();
        legacy.unsubscribe();
        await jest.advanceTimersByTimeAsync(1000);
      },
    );

    it("uses a newer legacy request after its config is persisted and read back", async () => {
      configApiService.get
        .mockResolvedValueOnce(response(false))
        .mockResolvedValueOnce(response(true))
        .mockRejectedValue(new Error("offline"));
      // Round-trip the write because the state provider can deserialize before the rollout reads it.
      jest.spyOn(userState, "update").mockImplementationOnce(async (configureState) => {
        const saved = ServerConfig.fromJSON(JSON.parse(JSON.stringify(configureState(null, null))));
        userState.nextState(saved);
        return saved;
      });

      const result = observeRollout(userId);
      const legacy = subscribeTo(sut.serverConfig$);
      await jest.advanceTimersByTimeAsync(0);
      expect(result.emissions).toEqual([null, false]);

      legacy.unsubscribe();
      await jest.advanceTimersByTimeAsync(RETRIEVAL_INTERVAL);
      expect(result.emissions).toEqual([null, false, null, true]);
      result.unsubscribe();
    });

    it("retires the previous fallback when the next refresh window starts", async () => {
      userState.nextState(savedRollout(true));
      configApiService.get
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValueOnce(response(false));
      const first = observeRollout(userId);

      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD);
      expect(first.emissions).toEqual([null, true]);

      await jest.advanceTimersByTimeAsync(RETRIEVAL_INTERVAL - SLOW_EMISSION_GUARD);
      const second = observeRollout(userId);
      await jest.advanceTimersByTimeAsync(0);

      expect(first.emissions).toEqual([null, true, null, false]);
      expect(second.emissions.at(-1)).toBe(false);
      expect(second.emissions).not.toContain(true);
      expect(configApiService.get).toHaveBeenCalledTimes(2);
      first.unsubscribe();
      second.unsubscribe();
    });

    it("uses a newer cached denial before the fallback deadline even if an older write lands later", async () => {
      userState.nextState(savedRollout(true));
      configApiService.get.mockImplementation(() => new Promise(() => {}));
      const result = observeRollout(userId);

      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD - 1);
      expect(result.emissions).toEqual([null]);
      userState.nextState(savedRollout(false, tooOld.getTime() + 1));
      userState.nextState(savedRollout(true));
      await jest.advanceTimersByTimeAsync(1);

      expect(result.emissions).toEqual([null, false]);
      await jest.advanceTimersByTimeAsync(RETRIEVAL_INTERVAL);
      expect(result.emissions).toEqual([null, false, null, false]);
      result.unsubscribe();
    });

    it("replaces a fallback approval when a newer cached denial arrives after the deadline", async () => {
      userState.nextState(savedRollout(true));
      configApiService.get.mockImplementation(() => new Promise(() => {}));
      const result = observeRollout(userId);

      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD);
      expect(result.emissions).toEqual([null, true]);

      userState.nextState(savedRollout(false, tooOld.getTime() + 1));
      userState.nextState(savedRollout(true));

      expect(result.emissions).toEqual([null, true, false]);
      result.unsubscribe();
    });

    it("ignores an older global cache write across two refresh attempts", async () => {
      const globalConfig = (enabled: boolean, requestStartedAt: number) =>
        new ServerConfig(
          new ServerConfigData(response(enabled)),
          activeApiUrl,
          undefined,
          requestStartedAt,
        );
      globalState.nextState({ [activeApiUrl]: globalConfig(false, tooOld.getTime() + 1) });
      configApiService.get.mockImplementation(() => new Promise(() => {}));
      const result = observeRollout(userId);

      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD);
      expect(result.emissions).toEqual([null, false]);
      globalState.nextState({ [activeApiUrl]: globalConfig(true, tooOld.getTime()) });
      await jest.advanceTimersByTimeAsync(RETRIEVAL_INTERVAL);

      expect(result.emissions).toEqual([null, false, null, false]);
      result.unsubscribe();
    });

    it("does not revive a cached approval after a live denial and later timeout", async () => {
      userState.nextState(savedRollout(true));
      configApiService.get
        .mockResolvedValueOnce(response(false))
        .mockImplementationOnce(() => new Promise(() => {}));

      const result = observeRollout(userId);
      await jest.advanceTimersByTimeAsync(0);
      expect(result.emissions).toEqual([null, false]);

      await jest.advanceTimersByTimeAsync(RETRIEVAL_INTERVAL + SLOW_EMISSION_GUARD);

      expect(result.emissions).toEqual([null, false, null, false]);
      result.unsubscribe();
    });

    it("still observes live flags when reading the fallback cache fails", async () => {
      userState.state$ = throwError(() => new Error("cache unavailable"));
      configApiService.get.mockResolvedValue(response(false));
      const result = observeRollout(userId);

      await jest.advanceTimersByTimeAsync(0);
      expect(result.emissions).toEqual([null, false]);
      result.unsubscribe();
    });

    it("discards the previous server's account cache when the API URL changes", async () => {
      userState.nextState(savedRollout(true));
      configApiService.get.mockRejectedValue(new Error("offline"));
      const result = observeRollout(userId);
      await jest.advanceTimersByTimeAsync(0);
      expect(result.emissions).toEqual([null, true]);

      globalState.nextState({
        [apiUrl(1)]: new ServerConfig(
          new ServerConfigData(response(false)),
          apiUrl(1),
          undefined,
          tooOld.getTime(),
        ),
      });
      activeEnvironment.next(environmentFactory(apiUrl(1)));
      await jest.advanceTimersByTimeAsync(0);
      expect(result.emissions).toEqual([null, true, null, false]);
      result.unsubscribe();
    });

    it("rejects unverified and mismatched cache origins even when the response advertises the current API URL", async () => {
      const data = new ServerConfigData(response(true));
      data.environment.api = activeApiUrl;
      userState.nextState(
        ServerConfig.fromJSON(JSON.parse(JSON.stringify(new ServerConfig(data)))),
      );
      globalState.nextState({
        [activeApiUrl]: ServerConfig.fromJSON(
          JSON.parse(JSON.stringify(new ServerConfig(data, apiUrl(1)))),
        ),
      });
      configApiService.get.mockRejectedValue(new Error("offline"));

      const result = observeRollout(userId);
      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD);

      expect(result.emissions).toEqual([null]);
      result.unsubscribe();
    });

    it.each(["an inactive account", "an unsubscribed reader"])(
      "forgets live approval on logout with %s",
      async (scope) => {
        const authStatus = new BehaviorSubject(AuthenticationStatus.Unlocked);
        authService.authStatusFor$.mockImplementation((id) =>
          id === userId ? authStatus : of(AuthenticationStatus.Unlocked),
        );
        configApiService.get.mockResolvedValueOnce(response(true));
        configApiService.get.mockRejectedValue(new Error("offline"));

        const first = observeRollout(userId);
        await jest.advanceTimersByTimeAsync(0);
        expect(first.emissions).toEqual([null, true]);

        if (scope === "an inactive account") {
          await accountService.switchAccount(otherUserId);
        } else {
          first.unsubscribe();
        }
        authStatus.next(AuthenticationStatus.LoggedOut);
        authStatus.next(AuthenticationStatus.Unlocked);
        await accountService.switchAccount(userId);
        const second = observeRollout(userId);
        await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD);

        expect(second.emissions).toEqual([null]);
        if (scope === "an inactive account") {
          expect(first.emissions).toEqual([null, true, null]);
          first.unsubscribe();
        }
        second.unsubscribe();
      },
    );

    it("keeps a legacy refresh in flight when an unrelated global cache entry changes", async () => {
      const fallback = savedRollout(false);
      globalState.nextState({ [activeApiUrl]: fallback });
      let finishRequest: (config: ServerConfigResponse) => void;
      configApiService.get.mockImplementation(
        () => new Promise((resolve) => (finishRequest = resolve)),
      );

      const legacy = subscribeTo(
        sut.serverConfig$.pipe(map((config) => config?.featureStates[rollout])),
      );
      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD - 1);
      globalState.nextState({ [activeApiUrl]: fallback, [apiUrl(1)]: savedRollout(false) });
      expect(configApiService.get).toHaveBeenCalledTimes(1);

      finishRequest(response(true));
      await jest.advanceTimersByTimeAsync(1);
      expect(legacy.emissions).toEqual([true]);
      expect(configApiService.get).toHaveBeenCalledTimes(1);
      legacy.unsubscribe();
    });

    it("does not emit the legacy fallback when a request fails after switching accounts", async () => {
      userState.nextState(savedRollout(true));
      stateProvider.singleUser.getFake(otherUserId, USER_SERVER_CONFIG).nextState(
        Object.assign(savedRollout(false), {
          requestApiUrl: apiUrl(1),
          requestAccountSessionId: undefined,
        }),
      );

      let rejectPrevious: (error: Error) => void;
      configApiService.get.mockImplementation((id) =>
        id === userId
          ? new Promise((_, reject) => (rejectPrevious = reject))
          : new Promise(() => {}),
      );

      const legacy = subscribeTo(
        sut.serverConfig$.pipe(map((config) => config?.featureStates[rollout])),
      );
      await jest.advanceTimersByTimeAsync(0);
      await accountService.switchAccount(otherUserId);
      rejectPrevious(new Error("Previous request lost its scope"));
      await jest.advanceTimersByTimeAsync(0);
      expect(legacy.emissions).toEqual([]);

      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD);
      expect(legacy.emissions).toEqual([false]);
      legacy.unsubscribe();
    });

    it("ignores fresh legacy account config tagged with a different sign-in", async () => {
      userState.nextState(
        new ServerConfig(new ServerConfigData(response(true)), activeApiUrl, "prior-sign-in"),
      );
      configApiService.get.mockRejectedValue(new Error("offline"));
      const legacy = subscribeTo(
        sut.serverConfig$.pipe(map((config) => config?.featureStates[rollout] ?? null)),
      );
      await jest.advanceTimersByTimeAsync(0);

      expect(legacy.emissions).toEqual([null]);
      legacy.unsubscribe();
    });

    it.each(["sign-in", "API URL"])(
      "skips a queued legacy user config write when the %s changes while persistence is pending",
      async (changed) => {
        configApiService.get
          .mockResolvedValueOnce(response(true))
          .mockImplementation(() => new Promise(() => {}));
        let releaseWrite: () => void;
        const pendingWrite = new Promise<void>((resolve) => (releaseWrite = resolve));
        const originalUpdate = userState.update.bind(userState);
        const updateSpy = jest
          .spyOn(userState, "update")
          .mockImplementationOnce(async (configureState, options) => {
            await pendingWrite;
            return originalUpdate(configureState, options);
          });

        const legacy = subscribeTo(sut.serverConfig$);
        await jest.advanceTimersByTimeAsync(0);
        expect(updateSpy).toHaveBeenCalledTimes(1);
        expect(userState.nextMock).not.toHaveBeenCalled();

        if (changed === "sign-in") {
          await accountService.addAccount(
            userId,
            mockAccountInfoWith({ sessionId: "next-sign-in" }),
          );
        } else {
          activeEnvironment.next(environmentFactory(apiUrl(2)));
        }

        releaseWrite();
        await jest.advanceTimersByTimeAsync(0);

        expect(userState.nextMock).not.toHaveBeenCalled();
        expect(await firstValueFrom(userState.state$)).toBeNull();
        legacy.unsubscribe();
      },
    );

    it("skips a queued legacy global config write when the API URL changes while persistence is pending", async () => {
      const globalEnvironment = new BehaviorSubject(environmentFactory(activeApiUrl));
      environmentService.globalEnvironment$ = globalEnvironment;
      await accountService.switchAccount(null);
      const globalSut = new DefaultConfigService(
        configApiService,
        environmentService,
        logService,
        stateProvider,
        authService,
        sdkService,
        accountService,
      );
      configApiService.get
        .mockResolvedValueOnce(response(true))
        .mockImplementation(() => new Promise(() => {}));
      let releaseWrite: () => void;
      const pendingWrite = new Promise<void>((resolve) => (releaseWrite = resolve));
      const originalUpdate = globalState.update.bind(globalState);
      const updateSpy = jest
        .spyOn(globalState, "update")
        .mockImplementationOnce(async (configureState, options) => {
          await pendingWrite;
          return originalUpdate(configureState, options);
        });

      const legacy = subscribeTo(globalSut.serverConfig$);
      await jest.advanceTimersByTimeAsync(0);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(globalState.nextMock).not.toHaveBeenCalled();

      globalEnvironment.next(environmentFactory(apiUrl(2)));
      releaseWrite();
      await jest.advanceTimersByTimeAsync(0);

      expect(globalState.nextMock).not.toHaveBeenCalled();
      expect(await firstValueFrom(globalState.state$)).toBeNull();
      legacy.unsubscribe();
    });

    it("guards queued cloud region writes against scope changes", async () => {
      const euResponse = serverConfigResponseFactory(undefined, undefined, { [rollout]: true });
      euResponse.environment.cloudRegion = "EU";
      configApiService.get
        .mockResolvedValueOnce(euResponse)
        .mockImplementation(() => new Promise(() => {}));

      let capturedGuard: (() => boolean) | undefined;
      let releaseRegionWrite: () => void;
      const pendingRegionWrite = new Promise<void>((resolve) => (releaseRegionWrite = resolve));
      environmentService.setCloudRegion.mockImplementationOnce(
        async (_id, _region, shouldUpdate) => {
          capturedGuard = shouldUpdate;
          await pendingRegionWrite;
        },
      );

      const legacy = subscribeTo(sut.serverConfig$);
      await jest.advanceTimersByTimeAsync(0);
      expect(environmentService.setCloudRegion).toHaveBeenCalledTimes(1);
      expect(capturedGuard?.()).toBe(true);

      activeEnvironment.next(environmentFactory(apiUrl(2)));
      expect(capturedGuard?.()).toBe(false);

      releaseRegionWrite();
      await jest.advanceTimersByTimeAsync(0);
      expect(userState.nextMock).not.toHaveBeenCalled();
      legacy.unsubscribe();
    });

    it("rejects account config written across logout when the next sign-in is offline", async () => {
      const authStatus = new BehaviorSubject(AuthenticationStatus.Unlocked);
      authService.authStatusFor$.mockReturnValue(authStatus);
      configApiService.get
        .mockResolvedValueOnce(response(true))
        .mockRejectedValue(new Error("offline"));

      let finishLegacyWrite: () => void;
      const write = new Promise<void>((resolve) => (finishLegacyWrite = resolve));
      const updateSpy = jest
        .spyOn(userState, "update")
        .mockImplementationOnce(async (configureState, options) => {
          if (options?.shouldUpdate != null && !options.shouldUpdate(null, null)) {
            return null;
          }
          const nextValue = configureState(null, null);
          await write;
          userState.nextState(nextValue);
          return nextValue;
        });

      const legacy = subscribeTo(sut.serverConfig$);
      await jest.advanceTimersByTimeAsync(0);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      legacy.unsubscribe();

      userState.nextState(null);
      authStatus.next(AuthenticationStatus.LoggedOut);
      await accountService.clean(userId);
      finishLegacyWrite();
      await jest.advanceTimersByTimeAsync(0);

      expect((await firstValueFrom(userState.state$))?.requestAccountSessionId).toBe(sessionId);
      await accountService.addAccount(userId, mockAccountInfoWith({ sessionId: "next-sign-in" }));
      authStatus.next(AuthenticationStatus.Unlocked);
      const result = observeRollout(userId);
      await jest.advanceTimersByTimeAsync(SLOW_EMISSION_GUARD);

      expect(result.emissions).toEqual([null]);
      result.unsubscribe();
    });

    it("emits related flags atomically and clears them when the vault locks", async () => {
      const ga = FeatureFlag.WindowsDesktopAutotypeGA;
      const status = new BehaviorSubject(AuthenticationStatus.Unlocked);
      const lockedStatusService = new DefaultConfigService(
        configApiService,
        environmentService,
        logService,
        stateProvider,
        mock<AuthService>({ authStatusFor$: () => status }),
        sdkService,
        accountService,
      );
      configApiService.get.mockResolvedValue(
        serverConfigResponseFactory(undefined, undefined, { [rollout]: true, [ga]: true }),
      );
      const flags = subscribeTo(
        lockedStatusService.getActiveUserFeatureFlags$([rollout, ga], userId),
      );
      await jest.advanceTimersByTimeAsync(0);
      status.next(AuthenticationStatus.Locked);

      expect(flags.emissions).toEqual([null, { [rollout]: true, [ga]: true }, null]);
      flags.unsubscribe();
    });
  });

  describe("userCachedFeatureFlag$", () => {
    it("maps saved user config to a feature flag", async () => {
      const updateFeature = (value: boolean) => {
        return new ServerConfig(
          new ServerConfigData({
            featureStates: {
              "test-feature": value,
            },
          }),
        );
      };

      const configService = new DefaultConfigService(
        configApiService,
        environmentService,
        logService,
        stateProvider,
        authService,
        sdkService,
        accountService,
      );

      userState.nextState(null);

      const promise = firstValueFrom(
        configService
          .userCachedFeatureFlag$("test-feature" as FeatureFlag, userId)
          .pipe(bufferCount(3)),
      );

      userState.nextState(updateFeature(true));
      userState.nextState(updateFeature(false));

      const values = await promise;

      // We wouldn't normally expect this to be undefined, the logic
      // should normally return the feature flags default value but since
      // we are faking a feature flag key, undefined is expected
      expect(values[0]).toBe(undefined);
      expect(values[1]).toBe(true);
      expect(values[2]).toBe(false);
    });
  });

  describe("feature flag overrides", () => {
    let sut: DefaultConfigService;
    let overrideState: FakeGlobalState<Record<string, boolean | number | string>>;
    const environmentSubject = new BehaviorSubject(environmentFactory(activeApiUrl));

    beforeAll(async () => {
      await accountService.switchAccount(null);
    });

    beforeEach(() => {
      Matrix.autoMockMethod(environmentService.getEnvironment$, () => environmentSubject);
      environmentService.globalEnvironment$ = environmentSubject;

      // Provide a fresh server config so serverConfig$ resolves without fetching
      globalState.stateSubject.next({ [activeApiUrl]: serverConfigFactory(activeApiUrl) });

      overrideState = stateProvider.global.getFake(GLOBAL_FEATURE_FLAG_OVERRIDES);

      sut = new DefaultConfigService(
        configApiService,
        environmentService,
        logService,
        stateProvider,
        authService,
        sdkService,
        accountService,
      );
    });

    it("returns the override value when one is present", async () => {
      overrideState.stateSubject.next({ [FeatureFlag.FedRampGovRegion]: true });

      const result = await firstValueFrom(sut.getFeatureFlag$(FeatureFlag.FedRampGovRegion));

      expect(result).toBe(true);
    });

    it("returns the override value for non-boolean types", async () => {
      overrideState.stateSubject.next({ [FeatureFlag.PM32180PremiumUpsellAccountAge]: 99 });

      const result = await firstValueFrom(
        sut.getFeatureFlag$(FeatureFlag.PM32180PremiumUpsellAccountAge),
      );

      expect(result).toBe(99);
    });

    it("falls through to the server config when the flag is not in the override map", async () => {
      overrideState.stateSubject.next({});
      const serverConfig = new ServerConfig(
        new ServerConfigData({
          featureStates: { [FeatureFlag.FedRampGovRegion]: true },
        }),
      );
      globalState.stateSubject.next({ [activeApiUrl]: serverConfig });

      const result = await firstValueFrom(sut.getFeatureFlag$(FeatureFlag.FedRampGovRegion));

      expect(result).toBe(true);
    });

    it("falls through to the default value when neither override nor server set the flag", async () => {
      overrideState.stateSubject.next({});

      const result = await firstValueFrom(sut.getFeatureFlag$(FeatureFlag.FedRampGovRegion));

      expect(result).toBe(false);
    });

    it("falls through to the default value when overrides state is null", async () => {
      overrideState.stateSubject.next(null);

      const result = await firstValueFrom(sut.getFeatureFlag$(FeatureFlag.FedRampGovRegion));

      expect(result).toBe(false);
    });

    it("userCachedFeatureFlag$ honors the override", async () => {
      overrideState.stateSubject.next({ [FeatureFlag.FedRampGovRegion]: true });
      userState.nextState(null);

      const result = await firstValueFrom(
        sut.userCachedFeatureFlag$(FeatureFlag.FedRampGovRegion, userId),
      );

      expect(result).toBe(true);
    });

    function configWithFlag(value: boolean) {
      const config = new ServerConfig(
        new ServerConfigData({ featureStates: { [FeatureFlag.FedRampGovRegion]: value } }),
      );
      config.utcDate = new Date();
      return config;
    }

    it("does not re-emit when a config refresh keeps the flag value", async () => {
      // Consumers restart their work on each emission, e.g. re-decrypting the whole vault.
      overrideState.stateSubject.next({});
      globalState.stateSubject.next({ [activeApiUrl]: configWithFlag(true) });

      const emitted: boolean[] = [];
      const subscription = sut
        .getFeatureFlag$(FeatureFlag.FedRampGovRegion)
        .subscribe((value) => emitted.push(value));
      await new Promise(process.nextTick);

      globalState.stateSubject.next({ [activeApiUrl]: configWithFlag(true) });
      await new Promise(process.nextTick);

      subscription.unsubscribe();
      expect(emitted).toEqual([true]);
    });

    it("re-emits when a config refresh changes the flag value", async () => {
      overrideState.stateSubject.next({});
      globalState.stateSubject.next({ [activeApiUrl]: configWithFlag(true) });

      const emitted: boolean[] = [];
      const subscription = sut
        .getFeatureFlag$(FeatureFlag.FedRampGovRegion)
        .subscribe((value) => emitted.push(value));
      await new Promise(process.nextTick);

      globalState.stateSubject.next({ [activeApiUrl]: configWithFlag(false) });
      await new Promise(process.nextTick);

      subscription.unsubscribe();
      expect(emitted).toEqual([true, false]);
    });
  });

  describe("flight recorder gate", () => {
    let sut: DefaultConfigService;
    let overrideState: FakeGlobalState<Record<string, boolean | number | string>>;
    const environmentSubject = new BehaviorSubject(environmentFactory(activeApiUrl));

    beforeAll(async () => {
      await accountService.switchAccount(null);
    });

    beforeEach(() => {
      Matrix.autoMockMethod(environmentService.getEnvironment$, () => environmentSubject);
      environmentService.globalEnvironment$ = environmentSubject;
      overrideState = stateProvider.global.getFake(GLOBAL_FEATURE_FLAG_OVERRIDES);
    });

    /** Builds the service over a fresh config carrying the given flag states. */
    const withConfig = async (featureStates: Record<string, AllowedFeatureFlagTypes>) => {
      const config = new ServerConfig(new ServerConfigData({ featureStates }));
      config.utcDate = new Date();
      globalState.stateSubject.next({ [activeApiUrl]: config });

      sut = new DefaultConfigService(
        configApiService,
        environmentService,
        logService,
        stateProvider,
        authService,
        sdkService,
        accountService,
      );
      await firstValueFrom(sut.serverConfig$);
    };

    it("enables the recorder when the flag is on", async () => {
      await withConfig({ [FeatureFlag.PM30935_FlightRecorderTsLogging]: true });

      expect(logService.enableRecorder).toHaveBeenCalledWith(true);
    });

    it("disables the recorder when the flag is absent", async () => {
      await withConfig({});

      expect(logService.enableRecorder).toHaveBeenCalledWith(false);
    });

    it("honours a local override", async () => {
      overrideState.stateSubject.next({
        [FeatureFlag.PM30935_FlightRecorderTsLogging]: true,
      });

      await withConfig({ [FeatureFlag.PM30935_FlightRecorderTsLogging]: false });

      expect(logService.enableRecorder).toHaveBeenCalledWith(true);
    });

    it("waits for the fetched config rather than gating on a stale one", async () => {
      const stale = new ServerConfig(
        new ServerConfigData({
          featureStates: { [FeatureFlag.PM30935_FlightRecorderTsLogging]: false },
        }),
      );
      stale.utcDate = tooOld;
      globalState.stateSubject.next({ [activeApiUrl]: stale });
      configApiService.get.mockResolvedValue(
        new ServerConfigResponse({
          featureStates: { [FeatureFlag.PM30935_FlightRecorderTsLogging]: true },
        }),
      );

      sut = new DefaultConfigService(
        configApiService,
        environmentService,
        logService,
        stateProvider,
        authService,
        sdkService,
        accountService,
      );
      await firstValueFrom(sut.serverConfig$);

      // Gating on the stale config would disable first and drop the startup queue.
      expect(logService.enableRecorder).not.toHaveBeenCalledWith(false);
      expect(logService.enableRecorder).toHaveBeenCalledWith(true);
    });

    it("does not read the flag when nothing subscribes", () => {
      new DefaultConfigService(
        configApiService,
        environmentService,
        logService,
        stateProvider,
        authService,
        sdkService,
        accountService,
      );

      // The gate hangs off the existing pipeline, so a run that never reads config
      // never enables the recorder.
      expect(logService.enableRecorder).not.toHaveBeenCalled();
    });
  });

  describe("slow configuration", () => {
    const environmentSubject = new BehaviorSubject<Environment>(null);

    let sut: DefaultConfigService = null;

    beforeEach(async () => {
      const config = serverConfigFactory("existing-data", tooOld);
      environmentService.globalEnvironment$ = environmentSubject;
      Matrix.autoMockMethod(environmentService.getEnvironment$, () => environmentSubject);

      globalState.stateSubject.next({ [apiUrl(0)]: config });
      userState.stateSubject.next({
        syncValue: true,
        combinedState: [userId, config],
      });

      configApiService.get.mockImplementation(() => {
        return new Promise<ServerConfigResponse>((resolve) => {
          setTimeout(() => {
            resolve(serverConfigResponseFactory("slow-response"));
          }, SLOW_EMISSION_GUARD + 20);
        });
      });

      sut = new DefaultConfigService(
        configApiService,
        environmentService,
        logService,
        stateProvider,
        authService,
        sdkService,
        accountService,
      );
    });

    afterEach(() => {
      jest.resetAllMocks();
    });

    it("emits old configuration when the http call takes a long time", async () => {
      environmentSubject.next(environmentFactory(apiUrl(0)));

      const configs = await firstValueFrom(sut.serverConfig$.pipe(bufferCount(2)));

      expect(configs[0].gitHash).toBe("existing-data");
      expect(configs[1].gitHash).toBe("slow-response");
    });
  });
});

describe("toSdkFeatureFlags", () => {
  it("keeps only the boolean feature states", () => {
    const config = new ServerConfig(
      new ServerConfigData({
        featureStates: {
          enabledFlag: true,
          disabledFlag: false,
          stringFlag: "on",
          numberFlag: 3,
        },
      }),
    );

    expect(toSdkFeatureFlags(config)).toEqual(
      new Map([
        ["enabledFlag", true],
        ["disabledFlag", false],
      ]),
    );
  });

  it("returns an empty map for an absent config", () => {
    expect(toSdkFeatureFlags(null)).toEqual(new Map());
  });
});

function apiUrl(count: number) {
  return `https://api${count}.test.com`;
}

function serverConfigFactory(hash: string, date: Date = new Date()) {
  const config = new ServerConfig(serverConfigDataFactory(hash));
  config.utcDate = date;
  return config;
}

function serverConfigDataFactory(hash?: string) {
  return new ServerConfigData(serverConfigResponseFactory(hash));
}

function serverConfigResponseFactory(
  hash?: string,
  bootstrap?: { type: string; idpLoginUrl?: string; cookieName?: string; cookieDomain?: string },
  featureStates: Record<string, AllowedFeatureFlagTypes> = {
    feat1: "off",
    feat2: "on",
    feat3: "off",
  },
) {
  return new ServerConfigResponse({
    version: "myConfigVersion",
    gitHash: hash ?? Utils.newGuid(), // Use optional git hash to store uniqueness value
    server: new ThirdPartyServerConfigResponse({
      name: "myThirdPartyServer",
      url: "www.example.com",
    }),
    environment: new EnvironmentServerConfigResponse({
      vault: "vault.example.com",
    }),
    featureStates,
    ...(bootstrap != null ? { communication: { bootstrap } } : {}),
  });
}

function environmentFactory(apiUrl: string, isCloud: boolean = true) {
  return {
    getApiUrl: () => apiUrl,
    getIdentityUrl: () => apiUrl,
    isCloud: () => isCloud,
  } as Environment;
}
