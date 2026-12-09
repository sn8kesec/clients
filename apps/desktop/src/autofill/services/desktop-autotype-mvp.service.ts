// MVP, delete with PM-41067

import { Injectable, OnDestroy } from "@angular/core";
import {
  catchError,
  combineLatest,
  concatMap,
  defer,
  distinctUntilChanged,
  filter,
  finalize,
  firstValueFrom,
  map,
  Observable,
  of,
  Subject,
  switchMap,
  takeUntil,
} from "rxjs";

import { Account, AccountService } from "@bitwarden/common/auth/abstractions/account.service";
import { AuthService } from "@bitwarden/common/auth/abstractions/auth.service";
import { AuthenticationStatus } from "@bitwarden/common/auth/enums/authentication-status";
import { BillingAccountProfileStateService } from "@bitwarden/common/billing/abstractions";
import { AutotypeFeatureFlagState } from "@bitwarden/common/desktop-native/enums/autotype-feature-flag-state.enum";
import { autotypeFeatureFlagState$ } from "@bitwarden/common/desktop-native/services/autotype-feature-flags";
import { DeviceType } from "@bitwarden/common/enums";
import { ConfigService } from "@bitwarden/common/platform/abstractions/config/config.service";
import { PlatformUtilsService } from "@bitwarden/common/platform/abstractions/platform-utils.service";
import { CipherService } from "@bitwarden/common/vault/abstractions/cipher.service";
import { CipherRepromptType } from "@bitwarden/common/vault/enums/cipher-reprompt-type";
import { CipherView } from "@bitwarden/common/vault/models/view/cipher.view";
import { LogService } from "@bitwarden/logging";
import { AUTOTYPE_SETTINGS_DISK, GlobalStateProvider, KeyDefinition } from "@bitwarden/state";
import { UserId } from "@bitwarden/user-core";

import { AutotypeConfig } from "../models/autotype-config";
import { AutotypeVaultData } from "../models/autotype-vault-data";
import { DEFAULT_KEYBOARD_SHORTCUT } from "../models/main-autotype-keyboard-shortcut";

import { DesktopAutotypeDefaultSettingPolicy } from "./desktop-autotype-policy.service";

export const AUTOTYPE_ENABLED = new KeyDefinition<boolean | null>(
  AUTOTYPE_SETTINGS_DISK,
  "autotypeEnabled",
  { deserializer: (b) => b },
);

export type Result<T, E = Error> = [E, null] | [null, T];

/*
  Valid windows shortcut keys: Control, Alt, Super, Shift, letters A - Z
  Valid macOS shortcut keys: Control, Alt, Super (Command), Shift, letters A - Z

  See Electron keyboard shortcut docs for more info:
  https://www.electronjs.org/docs/latest/tutorial/keyboard-shortcuts
*/
export const AUTOTYPE_KEYBOARD_SHORTCUT = new KeyDefinition<string[]>(
  AUTOTYPE_SETTINGS_DISK,
  "autotypeKeyboardShortcut",
  { deserializer: (b) => b },
);

@Injectable({
  providedIn: "root",
})
export class DesktopAutotypeMvpService implements OnDestroy {
  private readonly autotypeEnabledState = this.globalStateProvider.get(AUTOTYPE_ENABLED);
  private readonly autotypeKeyboardShortcut = this.globalStateProvider.get(
    AUTOTYPE_KEYBOARD_SHORTCUT,
  );

  private readonly isPremiumAccount$: Observable<boolean>;

  // The enabled/disabled state from the user settings menu
  autotypeEnabledUserSetting$: Observable<boolean> = of(false);

  autotypeKeyboardShortcut$: Observable<string[]> = of(DEFAULT_KEYBOARD_SHORTCUT);

  private destroy$ = new Subject<void>();

  constructor(
    private accountService: AccountService,
    private authService: AuthService,
    private cipherService: CipherService,
    private configService: ConfigService,
    private globalStateProvider: GlobalStateProvider,
    private platformUtilsService: PlatformUtilsService,
    private billingAccountProfileStateService: BillingAccountProfileStateService,
    private desktopAutotypePolicy: DesktopAutotypeDefaultSettingPolicy,
    private logService: LogService,
  ) {
    this.autotypeEnabledUserSetting$ = this.autotypeEnabledState.state$.pipe(
      map((enabled) => enabled ?? false),
      distinctUntilChanged(), // Only emit when the boolean result changes
      takeUntil(this.destroy$),
    );

    this.isPremiumAccount$ = this.accountService.activeAccount$.pipe(
      filter((account): account is Account => !!account),
      switchMap((account) =>
        this.billingAccountProfileStateService.hasPremiumFromAnySource$(account.id),
      ),
      distinctUntilChanged(), // Only emit when the boolean result changes
      takeUntil(this.destroy$),
    );

    this.autotypeKeyboardShortcut$ = this.autotypeKeyboardShortcut.state$.pipe(
      map((shortcut) => shortcut ?? DEFAULT_KEYBOARD_SHORTCUT),
      takeUntil(this.destroy$),
    );
  }

  async init() {
    // Autotype is supported for Windows and non-MAS macOS (Mac App Store builds run in
    // the App Sandbox where Accessibility-based autotype is unavailable).
    const device = this.platformUtilsService.getDevice();
    if (
      device !== DeviceType.WindowsDesktop &&
      (device !== DeviceType.MacOsDesktop || this.platformUtilsService.isMacAppStore())
    ) {
      return;
    }

    if (device === DeviceType.WindowsDesktop) {
      this.initWindowsRequestHandling();
    }

    // listen for changes in keyboard shortcut settings
    this.autotypeKeyboardShortcut$
      .pipe(
        concatMap(async (keyboardShortcut) => {
          const config: AutotypeConfig = {
            keyboardShortcut,
          };
          ipc.autofill.autotypeMvp.configure(config);
        }),
        takeUntil(this.destroy$),
      )
      .subscribe();

    if (device === DeviceType.WindowsDesktop) {
      this.autotypeFeatureEnabled$
        .pipe(
          concatMap(async (enabled) => {
            ipc.autofill.autotypeMvp.toggle(enabled);
          }),
          takeUntil(this.destroy$),
        )
        .subscribe();
      return;
    }

    this.initMacRequestHandling();
  }

  private initWindowsRequestHandling(): void {
    ipc.autofill.autotypeMvp.listenRequest(async (windowTitle, callback) => {
      const possibleCiphers = await this.matchCiphersToWindowTitle(windowTitle);
      const firstCipher = possibleCiphers?.at(0);
      const [error, vaultData] = getAutotypeVaultData(firstCipher);
      callback(error, vaultData);
    });

    // If `autotypeDefaultPolicy` is `true` for a user's organization, and the
    // user has never changed their local autotype setting (`autotypeEnabledState`),
    // we set their local setting to `true` (once the local user setting is changed
    // by this policy or the user themselves, the default policy should
    // never change the user setting again).
    combineLatest([
      this.autotypeEnabledState.state$,
      this.desktopAutotypePolicy.autotypeDefaultSetting$,
    ])
      .pipe(
        concatMap(async ([autotypeEnabledState, autotypeDefaultPolicy]) => {
          try {
            if (autotypeDefaultPolicy === true && autotypeEnabledState === null) {
              await this.setAutotypeEnabledState(true);
            }
          } catch {
            this.logService.error("Failed to set Autotype enabled state.");
          }
        }),
        takeUntil(this.destroy$),
      )
      .subscribe();
  }

  private initMacRequestHandling(): void {
    let activeUserId: UserId | undefined;
    let enabled: boolean | undefined;
    let generation = 0;
    this.accountService.activeAccount$
      .pipe(
        map((account) => account?.id),
        distinctUntilChanged(),
        switchMap((userId) => {
          // Invalidate queued replies and native input even when both accounts are unlocked.
          if (enabled === true) {
            ipc.autofill.autotypeMvp.toggle(false);
          }
          activeUserId = userId;
          enabled = undefined;
          generation++;
          return defer(() => {
            const status$ =
              userId == null
                ? of(AuthenticationStatus.LoggedOut)
                : this.authService.authStatusFor$(userId);
            return combineLatest([this.autotypeEnabledUserSetting$, status$]).pipe(
              map(([setting, status]) => setting && status === AuthenticationStatus.Unlocked),
            );
          }).pipe(
            // Fail closed until the next account switch can resubscribe to its own state.
            catchError(() => {
              this.logService.error(
                "Autotype disabled because the active vault status or eligibility could not be read.",
              );
              return of(false);
            }),
          );
        }),
        takeUntil(this.destroy$),
        finalize(() => {
          enabled = false;
          generation++;
          ipc.autofill.autotypeMvp.toggle(false);
        }),
      )
      .subscribe({
        next: (nextEnabled) => {
          if (nextEnabled !== enabled) {
            enabled = nextEnabled;
            generation++;
            ipc.autofill.autotypeMvp.toggle(enabled);
          }
        },
        error: () => {
          this.logService.error(
            "Autotype disabled because the active vault status could not be read.",
          );
        },
      });

    ipc.autofill.autotypeMvp.listenRequest(async (windowTitle, callback) => {
      const requestGeneration = generation;
      const userId = activeUserId;
      if (!enabled || userId == null) {
        callback(Error("Autotype requires an unlocked vault."), null);
        return;
      }

      try {
        const matches = await this.matchCiphersToWindowTitle(windowTitle, userId);
        if (!enabled || requestGeneration !== generation) {
          callback(Error("The active vault changed during autotype."), null);
          return;
        }
        if (matches.length > 1) {
          callback(Error("More than one vault item matches the window."), null);
          return;
        }

        const [error, vaultData] = getAutotypeVaultData(matches[0], true);
        callback(error, vaultData);
      } catch {
        callback(Error("Could not read the active vault for autotype."), null);
      }
    });
  }

  // Returns an observable that represents whether autotype is enabled for the current user.
  private get autotypeFeatureEnabled$(): Observable<boolean> {
    return combineLatest([
      // if the user has enabled the setting
      this.autotypeEnabledUserSetting$,
      // if the feature flag is set
      autotypeFeatureFlagState$(this.configService).pipe(
        map((state) => state === AutotypeFeatureFlagState.Mvp),
      ),
      // if there is an active account with an unlocked vault
      this.authService.activeAccountStatus$,
      // if the active user's account is Premium
      this.isPremiumAccount$,
    ]).pipe(
      map(
        ([settingsEnabled, ffEnabled, authStatus, isPremiumAcct]) =>
          settingsEnabled &&
          ffEnabled &&
          authStatus === AuthenticationStatus.Unlocked &&
          isPremiumAcct,
      ),
      distinctUntilChanged(), // Only emit when the boolean result changes
      takeUntil(this.destroy$),
    );
  }

  async setAutotypeEnabledState(enabled: boolean): Promise<void> {
    await this.autotypeEnabledState.update(() => enabled, {
      shouldUpdate: (currentlyEnabled) => currentlyEnabled !== enabled,
    });
  }

  async setAutotypeKeyboardShortcutState(keyboardShortcut: string[]): Promise<void> {
    await this.autotypeKeyboardShortcut.update(() => keyboardShortcut);
  }

  async matchCiphersToWindowTitle(windowTitle: string, userId?: UserId): Promise<CipherView[]> {
    const URI_PREFIX = "apptitle://";
    windowTitle = windowTitle.toLowerCase();

    const ciphers = await firstValueFrom(
      userId != null
        ? this.cipherService.cipherViews$(userId)
        : this.accountService.activeAccount$.pipe(
            map((account) => account?.id),
            filter((userId): userId is UserId => userId != null),
            switchMap((userId) => this.cipherService.cipherViews$(userId)),
          ),
    );

    const possibleCiphers = (userId == null ? ciphers : (ciphers ?? [])).filter((c) => {
      return (
        c.login?.username &&
        c.login?.password &&
        c.deletedDate == null &&
        (userId == null || c.archivedDate == null) &&
        (userId == null ? c.login.uris : (c.login.uris ?? [])).some((u) => {
          if (u.uri?.indexOf(URI_PREFIX) !== 0) {
            return false;
          }

          const uri = u.uri.substring(URI_PREFIX.length).toLowerCase();

          return (userId == null || uri.trim().length > 0) && windowTitle.includes(uri);
        })
      );
    });

    return possibleCiphers;
  }

  ngOnDestroy() {
    this.destroy$.next();
    this.destroy$.complete();
  }
}

/**
 * @return an `AutotypeVaultData` object or an `Error` if the
 * cipher or vault data within are undefined.
 */
export function getAutotypeVaultData(
  cipherView: CipherView | undefined,
  requireNoReprompt = false,
): Result<AutotypeVaultData> {
  if (!cipherView) {
    return [Error("No matching vault item."), null];
  } else if (
    requireNoReprompt &&
    (cipherView.reprompt ?? CipherRepromptType.None) !== CipherRepromptType.None
  ) {
    return [Error("The matching vault item requires a password reprompt."), null];
  } else if (cipherView.login.username === undefined || cipherView.login.password === undefined) {
    return [Error("Vault item is undefined."), null];
  } else {
    const vaultData: AutotypeVaultData = {
      username: cipherView.login.username,
      password: cipherView.login.password,
    };
    return [null, vaultData];
  }
}
