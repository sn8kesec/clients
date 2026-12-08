import {
  catchError,
  combineLatest,
  connect,
  defer,
  distinctUntilChanged,
  EMPTY,
  exhaustMap,
  filter,
  firstValueFrom,
  map,
  merge,
  Observable,
  of,
  ReplaySubject,
  scan,
  share,
  shareReplay,
  startWith,
  switchMap,
  take,
  takeUntil,
  tap,
  timer,
  withLatestFrom,
} from "rxjs";
import { SemVer } from "semver";

import { newGuid } from "@bitwarden/guid";
import { ServerCommunicationConfig } from "@bitwarden/sdk-internal";
import { CONFIG_DISK, KeyDefinition, StateProvider, UserKeyDefinition } from "@bitwarden/state";

import { AccountService } from "../../../auth/abstractions/account.service";
import { AuthService } from "../../../auth/abstractions/auth.service";
import { AuthenticationStatus } from "../../../auth/enums/authentication-status";
import {
  AllowedFeatureFlagTypes,
  FeatureFlag,
  FeatureFlagValueType,
  getFeatureFlagValue,
} from "../../../enums/feature-flag.enum";
import { UserId } from "../../../types/guid";
import { ConfigApiServiceAbstraction } from "../../abstractions/config/config-api.service.abstraction";
import { ConfigService, FeatureFlagValues } from "../../abstractions/config/config.service";
import { ServerConfig } from "../../abstractions/config/server-config";
import { Environment, EnvironmentService, Region } from "../../abstractions/environment.service";
import { LogService } from "../../abstractions/log.service";
import { SdkService } from "../../abstractions/sdk/sdk.service";
import { devFlagEnabled, devFlagValue } from "../../misc/flags";
import { ServerConfigData } from "../../models/data/server-config.data";
import { ServerSettings } from "../../models/domain/server-settings";
import { ServerConfigResponse } from "../../models/response/server-config.response";

export const RETRIEVAL_INTERVAL = devFlagEnabled("configRetrievalIntervalMs")
  ? (devFlagValue("configRetrievalIntervalMs") as number)
  : 3_600_000; // 1 hour

export const SLOW_EMISSION_GUARD = 800;

export type ApiUrl = string;

export const USER_SERVER_CONFIG = new UserKeyDefinition<ServerConfig>(CONFIG_DISK, "serverConfig", {
  deserializer: (data) => (data == null ? null : ServerConfig.fromJSON(data)),
  clearOn: ["logout"],
});

export const GLOBAL_SERVER_CONFIGURATIONS = KeyDefinition.record<ServerConfig, ApiUrl>(
  CONFIG_DISK,
  "byServer",
  {
    deserializer: (data) => (data == null ? null : ServerConfig.fromJSON(data)),
  },
);

export const GLOBAL_FEATURE_FLAG_OVERRIDES = KeyDefinition.record<
  AllowedFeatureFlagTypes,
  FeatureFlag
>(CONFIG_DISK, "featureFlagOverrides", {
  deserializer: (data) => data,
});

/** The SDK only takes boolean flags. Nullable so an absent config passes straight through. */
export function toSdkFeatureFlags(config: ServerConfig | null): Map<string, boolean> {
  return new Map(
    Object.entries(config?.featureStates ?? {})
      .filter(([, value]) => typeof value === "boolean")
      .map(([key, value]) => [key, value] as [string, boolean]),
  );
}

const environmentComparer = (previous: Environment, current: Environment) => {
  return (
    previous.getApiUrl() === current.getApiUrl() &&
    previous.getIdentityUrl() === current.getIdentityUrl()
  );
};

// FIXME: currently we are limited to api requests for active users. Update to accept a UserId and APIUrl once ApiService supports it.
export class DefaultConfigService implements ConfigService {
  private readonly clientInstanceId = newGuid();
  private lastRequestStartedAt = 0;
  private serverCommunicationConfigSubject = new ReplaySubject<ServerCommunicationConfig>(1);

  serverConfig$: Observable<ServerConfig | null>;
  serverCommunicationConfig$ = this.serverCommunicationConfigSubject.asObservable();

  serverSettings$: Observable<ServerSettings>;

  cloudRegion$: Observable<Region>;

  // A legacy write can land out of order, even after an account switch.
  private readonly lastRolloutConfig = new Map<UserId, Map<ApiUrl, ServerConfig>>();
  private readonly lastGlobalRolloutConfig = new Map<ApiUrl, ServerConfig>();
  private readonly activeUserRollout$: Observable<{
    userId: UserId;
    config: ServerConfig;
  } | null>;

  private featureFlagOverrides$: Observable<Partial<
    Record<FeatureFlag, AllowedFeatureFlagTypes>
  > | null>;

  constructor(
    private configApiService: ConfigApiServiceAbstraction,
    private environmentService: EnvironmentService,
    private logService: LogService,
    private stateProvider: StateProvider,
    private authService: AuthService,
    private sdkService: SdkService,
    private accountService: AccountService,
  ) {
    const globalConfig$ = this.environmentService.globalEnvironment$.pipe(
      distinctUntilChanged(environmentComparer),
      switchMap((environment) => this.legacyConfigForScope$(environment, null)),
    );

    this.serverConfig$ = this.stateProvider.activeUserId$.pipe(
      distinctUntilChanged(),
      switchMap((userId) => {
        if (userId == null) {
          return globalConfig$;
        }

        return this.authService.authStatusFor$(userId).pipe(
          map((authStatus) => authStatus === AuthenticationStatus.Unlocked),
          distinctUntilChanged(),
          switchMap((isUnlocked) =>
            isUnlocked
              ? combineLatest([
                  this.environmentService
                    .getEnvironment$(userId)
                    .pipe(distinctUntilChanged(environmentComparer)),
                  this.accountSessionId$(userId),
                ]).pipe(
                  switchMap(([environment, sessionId]) =>
                    this.legacyConfigForScope$(environment, userId, sessionId),
                  ),
                )
              : globalConfig$,
          ),
        );
      }),
      share({ connector: () => new ReplaySubject(1), resetOnRefCountZero: () => timer(1000) }),
    );

    this.cloudRegion$ = this.serverConfig$.pipe(
      map((config) => config?.environment?.cloudRegion ?? Region.US),
    );

    this.serverSettings$ = this.serverConfig$.pipe(
      map((config) => config?.settings ?? new ServerSettings()),
    );

    this.featureFlagOverrides$ = this.stateProvider.getGlobal(GLOBAL_FEATURE_FLAG_OVERRIDES).state$;

    this.activeUserRollout$ = this.stateProvider.activeUserId$.pipe(
      distinctUntilChanged(),
      switchMap((userId) => {
        if (userId == null) {
          return of(null);
        }
        return defer(() => this.authService.authStatusFor$(userId)).pipe(
          map((status) => status === AuthenticationStatus.Unlocked),
          distinctUntilChanged(),
          switchMap((unlocked) =>
            unlocked
              ? combineLatest([
                  this.environmentService
                    .getEnvironment$(userId)
                    .pipe(distinctUntilChanged(environmentComparer)),
                  this.accountSessionId$(userId),
                ]).pipe(
                  switchMap(([environment, sessionId]) =>
                    timer(RETRIEVAL_INTERVAL, RETRIEVAL_INTERVAL).pipe(
                      startWith(0),
                      switchMap(() =>
                        this.readRolloutConfig$(userId, environment.getApiUrl(), sessionId).pipe(
                          map((config) => (config == null ? null : { userId, config })),
                          startWith(null),
                        ),
                      ),
                    ),
                  ),
                )
              : of(null),
          ),
          // A failure for one account must not stop observation of later accounts.
          catchError(() => of(null)),
          startWith(null),
        );
      }),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
  }

  getFeatureFlag$<Flag extends FeatureFlag>(key: Flag) {
    return combineLatest([this.serverConfig$, this.featureFlagOverrides$]).pipe(
      map(([serverConfig, overrides]) => this.resolveFlag(serverConfig, overrides, key)),
      // Config refreshes re-emit unchanged flags; consumers would restart their work each time.
      distinctUntilChanged(),
    );
  }

  getActiveUserFeatureFlags$<Flag extends FeatureFlag>(keys: readonly Flag[], userId: UserId) {
    if (userId == null) {
      return of(null);
    }
    return combineLatest([this.activeUserRollout$, this.featureFlagOverrides$]).pipe(
      map(([result, overrides]) => {
        if (result?.userId !== userId) {
          return null;
        }
        return Object.fromEntries(
          keys.map((key) => [key, this.resolveFlag(result.config, overrides, key)]),
        ) as FeatureFlagValues<Flag>;
      }),
      distinctUntilChanged(
        (previous, current) =>
          previous === current ||
          (previous != null &&
            current != null &&
            keys.every((key) => previous[key] === current[key])),
      ),
    );
  }

  private accountSessionId$(userId: UserId): Observable<string | undefined> {
    return this.accountService.accounts$.pipe(
      map((accounts) => accounts[userId]?.sessionId),
      distinctUntilChanged(),
    );
  }

  private readRolloutConfig$(
    userId: UserId,
    apiUrl: string,
    sessionId: string | undefined,
  ): Observable<ServerConfig | null> {
    const response$ = defer(async () => {
      const requestStartedAt = this.nextRequestStartedAt();
      const response = await this.configApiService.get(userId, apiUrl, sessionId);
      return new ServerConfig(
        new ServerConfigData(response),
        apiUrl,
        sessionId,
        requestStartedAt,
        this.clientInstanceId,
      );
    }).pipe(
      map((config) => this.rememberRolloutConfig(userId, apiUrl, config)),
      catchError(() => of(null)),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
    const success$ = response$.pipe(filter((config) => config != null));
    const previous = this.lastRolloutConfig.get(userId)?.get(apiUrl);
    const previousForSession =
      previous != null && previous.requestAccountSessionId === sessionId ? previous : null;
    // A delayed write can appear after a newer config. Keep the newest request observed.
    const fallback$ = defer(() => this.userConfigFor$(userId)).pipe(
      map((config) =>
        sessionId != null &&
        config?.requestApiUrl === apiUrl &&
        config.requestAccountSessionId === sessionId &&
        this.hasIssuableRequestStart(config)
          ? config
          : null,
      ),
      catchError(() => of(null)),
      scan((latest, candidate) => this.newestRequestConfig(latest, candidate), previousForSession),
      distinctUntilChanged(),
      tap((config) => {
        if (config != null) {
          this.rememberRolloutConfig(userId, apiUrl, config);
        }
      }),
      switchMap((config) =>
        config != null
          ? of(config)
          : this.globalConfigFor$(apiUrl).pipe(
              map((globalConfig) =>
                globalConfig?.requestApiUrl === apiUrl && this.hasIssuableRequestStart(globalConfig)
                  ? globalConfig
                  : null,
              ),
              catchError(() => of(null)),
              scan(
                (latest, candidate) => this.newestRequestConfig(latest, candidate),
                this.lastGlobalRolloutConfig.get(apiUrl) ?? null,
              ),
              tap((globalConfig) => {
                if (globalConfig != null) {
                  this.lastGlobalRolloutConfig.set(apiUrl, globalConfig);
                }
              }),
            ),
      ),
    );
    const fallbackReady$ = merge(
      timer(SLOW_EMISSION_GUARD),
      response$.pipe(filter((config) => config == null)),
    ).pipe(take(1));
    return merge(
      combineLatest([fallback$, fallbackReady$]).pipe(
        map(([config]) => config),
        distinctUntilChanged(),
        takeUntil(success$),
      ),
      success$,
    );
  }

  private nextRequestStartedAt(): number {
    this.lastRequestStartedAt = Math.max(Date.now(), this.lastRequestStartedAt + 1);
    return this.lastRequestStartedAt;
  }

  private newestRequestConfig(latest: ServerConfig | null, candidate: ServerConfig | null) {
    if (candidate?.requestStartedAt == null) {
      return latest;
    }
    if (latest?.requestStartedAt == null) {
      return candidate;
    }

    // A clock correction across restarts can make a persisted request stamp look newer.
    const candidateIsCurrent = candidate.requestClientInstanceId === this.clientInstanceId;
    const latestIsCurrent = latest.requestClientInstanceId === this.clientInstanceId;
    if (candidateIsCurrent !== latestIsCurrent) {
      return candidateIsCurrent ? candidate : latest;
    }
    return candidate.requestStartedAt > latest.requestStartedAt ? candidate : latest;
  }

  // A clock correction can leave a persisted stamp ahead of the client's clock.
  private hasIssuableRequestStart(config: ServerConfig): boolean {
    return (
      config.requestStartedAt == null ||
      config.requestStartedAt <= Math.max(Date.now(), this.lastRequestStartedAt)
    );
  }

  private rememberRolloutConfig(
    userId: UserId,
    apiUrl: ApiUrl,
    config: ServerConfig,
  ): ServerConfig {
    const configs = this.lastRolloutConfig.get(userId);
    if (configs != null) {
      const previous = configs.get(apiUrl);
      const newest =
        previous?.requestAccountSessionId === config.requestAccountSessionId
          ? this.newestRequestConfig(previous ?? null, config)
          : config;
      configs.set(apiUrl, newest);
      return newest;
    }

    this.lastRolloutConfig.set(userId, new Map([[apiUrl, config]]));
    // Keep observing logout after this account or the rollout reader loses its last subscriber.
    defer(() => this.authService.authStatusFor$(userId))
      .pipe(
        filter((status) => status === AuthenticationStatus.LoggedOut),
        take(1),
      )
      .subscribe({
        complete: () => this.lastRolloutConfig.delete(userId),
        error: () => this.lastRolloutConfig.delete(userId),
      });
    return config;
  }

  userCachedFeatureFlag$<Flag extends FeatureFlag>(key: Flag, userId: UserId) {
    return combineLatest([
      this.stateProvider.getUser(userId, USER_SERVER_CONFIG).state$,
      this.featureFlagOverrides$,
    ]).pipe(map(([config, overrides]) => this.resolveFlag(config, overrides, key)));
  }

  async getFeatureFlag<Flag extends FeatureFlag>(key: Flag) {
    return await firstValueFrom(this.getFeatureFlag$(key));
  }

  private resolveFlag<Flag extends FeatureFlag>(
    serverConfig: ServerConfig | null,
    overrides: Partial<Record<FeatureFlag, AllowedFeatureFlagTypes>> | null,
    key: Flag,
  ): FeatureFlagValueType<Flag> {
    if (overrides != null && overrides[key] != null) {
      return overrides[key] as FeatureFlagValueType<Flag>;
    }
    return getFeatureFlagValue(serverConfig, key);
  }

  checkServerMeetsVersionRequirement$(minimumRequiredServerVersion: SemVer) {
    return this.serverConfig$.pipe(
      map((serverConfig) => {
        if (serverConfig == null) {
          return false;
        }
        const serverVersion = new SemVer(serverConfig.version);
        return serverVersion.compare(minimumRequiredServerVersion) >= 0;
      }),
    );
  }

  async ensureConfigFetched() {
    // Triggering a retrieval for the given user ensures that the config is less than RETRIEVAL_INTERVAL old
    await firstValueFrom(this.serverConfig$);
  }

  private olderThanRetrievalInterval(date: Date) {
    return new Date().getTime() - date.getTime() > RETRIEVAL_INTERVAL;
  }

  /**
   * Pushes the flight recorder flag to `LogService`. `LogService` can't depend on this
   * service without a cycle, since this service depends on it.
   * Remove with `PM30935_FlightRecorderTsLogging`.
   */
  private async gateLogRecorder(serverConfig: ServerConfig | null): Promise<void> {
    try {
      const overrides = await firstValueFrom(this.featureFlagOverrides$);
      this.logService.enableRecorder(
        this.resolveFlag(serverConfig, overrides, FeatureFlag.PM30935_FlightRecorderTsLogging),
      );
    } catch {
      // Never let log plumbing break the config pipeline.
    }
  }

  private legacyConfigForScope$(
    environment: Environment,
    userId: UserId | null,
    sessionId?: string,
  ): Observable<ServerConfig | null> {
    const globalConfig$ = this.globalConfigFor$(environment.getApiUrl());
    const configs$ =
      userId == null
        ? globalConfig$.pipe(map((config) => ({ config, fallback: config })))
        : this.userConfigFor$(userId).pipe(
            map((config) =>
              (config?.requestApiUrl != null && config.requestApiUrl !== environment.getApiUrl()) ||
              (config?.requestAccountSessionId != null &&
                config.requestAccountSessionId !== sessionId)
                ? null
                : config,
            ),
            switchMap((config) =>
              config == null
                ? globalConfig$.pipe(map((fallback) => ({ config, fallback })))
                : of({ config, fallback: config }),
            ),
          );

    const needsRefresh = (config: ServerConfig | null): boolean =>
      config == null || this.olderThanRetrievalInterval(config.utcDate);

    // Keep an in-flight renewal when cache state changes within the same request scope.
    return configs$.pipe(
      connect(
        (shared$) =>
          merge(
            shared$.pipe(
              map(({ config }) => config),
              filter((config) => !needsRefresh(config)),
              tap((config) => void this.gateLogRecorder(config)),
            ),
            shared$.pipe(
              exhaustMap(({ config }) =>
                needsRefresh(config)
                  ? this.renewConfig$(config, userId, environment, sessionId).pipe(
                      withLatestFrom(shared$),
                      filter(([, current]) => needsRefresh(current.config)),
                      map(([, current]) => current.fallback),
                    )
                  : EMPTY,
              ),
            ),
          ),
        { connector: () => new ReplaySubject(1) },
      ),
    );
  }

  // Keep the timeout and error fallback in the subscription for this account and environment.
  private renewConfig$(
    existingConfig: ServerConfig | null,
    userId: UserId | null,
    environment: Environment,
    sessionId: string | undefined,
  ): Observable<void> {
    return new Observable((subscriber) => {
      const renewal = new AbortController();
      const handle = setTimeout(() => {
        this.logService.info("Environment did not respond in time, emitting previous config.");
        subscriber.next();
      }, SLOW_EMISSION_GUARD);

      const renew = async () => {
        try {
          const requestStartedAt = this.nextRequestStartedAt();
          const apiUrl = environment.getApiUrl();
          const response = await this.configApiService.get(userId, apiUrl, sessionId, {
            signal: renewal.signal,
            identityUrl: environment.getIdentityUrl(),
          });
          clearTimeout(handle);
          if (subscriber.closed) {
            return;
          }
          const newConfig = new ServerConfig(
            new ServerConfigData(response),
            apiUrl,
            sessionId,
            requestStartedAt,
            this.clientInstanceId,
          );

          this.parseBootstrapConfig(response);

          // Update the environment region
          if (
            newConfig?.environment?.cloudRegion != null &&
            existingConfig?.environment?.cloudRegion != newConfig.environment.cloudRegion
          ) {
            // Null userId sets global, otherwise sets to the given user
            await this.environmentService.setCloudRegion(
              userId,
              newConfig?.environment?.cloudRegion,
              () => !subscriber.closed,
            );
          }

          if (subscriber.closed) {
            return;
          }
          if (userId == null) {
            // update global state with new pulled config
            await this.stateProvider.getGlobal(GLOBAL_SERVER_CONFIGURATIONS).update(
              (configs) => {
                return { ...configs, [apiUrl]: newConfig };
              },
              {
                shouldUpdate: () => !subscriber.closed,
              },
            );
          } else {
            // The SDK client must hold the new flags before anything observing the stored config reacts.
            await this.sdkService.setFlags(userId, toSdkFeatureFlags(newConfig));
            if (subscriber.closed) {
              return;
            }
            // update state with new pulled config
            await this.stateProvider.getUser(userId, USER_SERVER_CONFIG).update(() => newConfig, {
              shouldUpdate: () => !subscriber.closed,
            });
          }
        } catch (error) {
          this.logService.error(
            `Unable to fetch ServerConfig from ${environment.getApiUrl()}`,
            error,
          );
          subscriber.next();
        } finally {
          subscriber.complete();
        }
      };
      void renew();
      return () => {
        renewal.abort();
        clearTimeout(handle);
      };
    });
  }

  private globalConfigFor$(apiUrl: string): Observable<ServerConfig | null> {
    return this.stateProvider
      .getGlobal(GLOBAL_SERVER_CONFIGURATIONS)
      .state$.pipe(map((configs) => configs?.[apiUrl] ?? null));
  }

  private userConfigFor$(userId: UserId): Observable<ServerConfig | null> {
    return this.stateProvider.getUser(userId, USER_SERVER_CONFIG).state$;
  }

  private parseBootstrapConfig(response: ServerConfigResponse) {
    const bootstrap = response.communication?.bootstrap ?? null;
    const vaultUrl = response.environment?.vault;

    // Emit communication config so subscribers (e.g. ServerCommunicationConfigService) can persist it
    const communicationConfig: ServerCommunicationConfig =
      bootstrap?.type === "ssoCookieVendor" && vaultUrl != null
        ? {
            bootstrap: {
              type: "ssoCookieVendor",
              idpLoginUrl: bootstrap.idpLoginUrl,
              cookieName: bootstrap.cookieName,
              cookieDomain: bootstrap.cookieDomain,
              vaultUrl: vaultUrl,
              cookieValue: undefined,
            },
          }
        : { bootstrap: { type: "direct" } };
    this.serverCommunicationConfigSubject.next(communicationConfig);
  }
}
