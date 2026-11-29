// MVP, delete with PM-41067

import { randomUUID } from "crypto";

import { globalShortcut, ipcMain, systemPreferences } from "electron";

import { autotype_mvp } from "@bitwarden/desktop-napi";
import { LogService } from "@bitwarden/logging";

import { WindowMain } from "../../main/window.main";
import { stringIsNotUndefinedNullAndEmpty } from "../../utils";
import { AutotypeConfig } from "../models/autotype-config";
import { AutotypeMatchError } from "../models/autotype-errors";
import { AutotypeExecuteRequest, AutotypeVaultData } from "../models/autotype-vault-data";
import { AUTOTYPE_MVP_IPC_CHANNELS } from "../models/ipc-channels";
import { AutotypeKeyboardShortcut } from "../models/main-autotype-keyboard-shortcut";

interface PendingAutotypeRequest {
  requestId: string;
  windowTitle: string;
}

export class MainDesktopAutotypeMvpService {
  private autotypeKeyboardShortcut: AutotypeKeyboardShortcut;

  // Single-use pending request created when the autotype keyboard shortcut fires.
  // Cleared when consumed, on error, or when autotype is disabled/reconfigured so stale
  // renderer replies cannot execute against a later shortcut or after autotype is disabled.
  private pendingRequest: PendingAutotypeRequest | null = null;
  private hasPromptedAccessibility = false;

  constructor(
    private logService: LogService,
    private windowMain: WindowMain,
  ) {
    this.autotypeKeyboardShortcut = new AutotypeKeyboardShortcut();

    this.registerIpcListeners();
  }

  registerIpcListeners() {
    ipcMain.on(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE, (_event, enable: boolean) => {
      if (enable) {
        this.enableAutotype();
      } else {
        this.disableAutotype();
      }
    });

    ipcMain.on(AUTOTYPE_MVP_IPC_CHANNELS.CONFIGURE, (_event, config: AutotypeConfig) => {
      const newKeyboardShortcut = new AutotypeKeyboardShortcut();
      const newKeyboardShortcutIsValid = newKeyboardShortcut.set(config.keyboardShortcut);

      if (!newKeyboardShortcutIsValid) {
        this.logService.error("Configure autotype failed: the keyboard shortcut is invalid.");
        return;
      }

      this.setKeyboardShortcut(newKeyboardShortcut);
    });

    ipcMain.on(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE, (_event, vaultData: AutotypeExecuteRequest) => {
      if (
        this.pendingRequest == null ||
        vaultData?.requestId == null ||
        vaultData.requestId !== this.pendingRequest.requestId
      ) {
        this.logService.error(
          "Autotype cancelled: no matching pending autotype request for this reply.",
        );
        return;
      }

      const { windowTitle: expectedWindowTitle } = this.pendingRequest;
      this.pendingRequest = null;

      if (
        stringIsNotUndefinedNullAndEmpty(vaultData.username) &&
        stringIsNotUndefinedNullAndEmpty(vaultData.password)
      ) {
        // The returned promise never rejects: every failure is caught and reported inside.
        void this.doAutotype(
          vaultData,
          expectedWindowTitle,
          this.autotypeKeyboardShortcut.getArrayFormat(),
        );
      }
    });

    ipcMain.on(
      AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR,
      (_event, matchError: AutotypeMatchError) => {
        if (
          matchError?.requestId == null ||
          this.pendingRequest?.requestId === matchError.requestId
        ) {
          this.pendingRequest = null;
        }

        // IPC payloads are untrusted; log only the fields that are actually present.
        if (matchError == null) {
          return;
        }

        if (stringIsNotUndefinedNullAndEmpty(matchError.windowTitle)) {
          this.logService.debug(
            AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR,
            "No match for window: " + matchError.windowTitle,
          );
        }
        if (stringIsNotUndefinedNullAndEmpty(matchError.errorMessage)) {
          this.logService.error(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR, matchError.errorMessage);
        }
      },
    );
  }

  // Deregister the keyboard shortcut if registered and invalidate any in-flight request.
  disableAutotype() {
    this.pendingRequest = null;
    const formattedKeyboardShortcut = this.autotypeKeyboardShortcut.getElectronFormat();

    if (globalShortcut.isRegistered(formattedKeyboardShortcut)) {
      globalShortcut.unregister(formattedKeyboardShortcut);
      this.logService.debug("Autotype disabled.");
    } else {
      this.logService.debug("Autotype is not registered, implicitly disabled.");
    }
  }

  dispose() {
    ipcMain.removeAllListeners(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);
    ipcMain.removeAllListeners(AUTOTYPE_MVP_IPC_CHANNELS.CONFIGURE);
    ipcMain.removeAllListeners(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
    ipcMain.removeAllListeners(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR);

    // Also unregister the global shortcut
    this.disableAutotype();
  }

  // Register the current keyboard shortcut if not already registered.
  private enableAutotype() {
    this.maybePromptMacAccessibility(false);

    const formattedKeyboardShortcut = this.autotypeKeyboardShortcut.getElectronFormat();
    if (globalShortcut.isRegistered(formattedKeyboardShortcut)) {
      this.logService.debug(
        "Autotype is already enabled with this keyboard shortcut: " + formattedKeyboardShortcut,
      );
      return;
    }

    const result = globalShortcut.register(
      this.autotypeKeyboardShortcut.getElectronFormat(),
      () => {
        if (this.windowMain.win != null && !this.windowMain.win.isDestroyed()) {
          let windowTitle: string;
          try {
            windowTitle = autotype_mvp.getForegroundWindowTitle();
          } catch (error) {
            this.pendingRequest = null;
            const message = this.formatNativeError(error);
            this.logService.error(message);
            this.maybePromptMacAccessibility(true);
            this.reportAutotypeError(message);
            return;
          }

          if (!stringIsNotUndefinedNullAndEmpty(windowTitle)) {
            this.pendingRequest = null;
            const message = "Autotype cancelled: could not read the focused window title.";
            this.logService.error(message);
            this.reportAutotypeError(message);
            return;
          }

          const requestId = randomUUID();
          this.pendingRequest = { requestId, windowTitle };

          this.windowMain.win.webContents.send(AUTOTYPE_MVP_IPC_CHANNELS.LISTEN, {
            requestId,
            windowTitle,
          });
        } else {
          this.logService.debug(
            "Autotype keyboard shortcut activated, but the main window does not exist.",
          );
        }
      },
    );

    result
      ? this.logService.debug("Autotype enabled.")
      : this.logService.error("Failed to enable Autotype.");
  }

  // Set the keyboard shortcut if it differs from the present one. If
  // the keyboard shortcut is set, de-register the old shortcut first.
  private setKeyboardShortcut(keyboardShortcut: AutotypeKeyboardShortcut) {
    if (
      keyboardShortcut.getElectronFormat() !== this.autotypeKeyboardShortcut.getElectronFormat()
    ) {
      const registered = globalShortcut.isRegistered(
        this.autotypeKeyboardShortcut.getElectronFormat(),
      );
      if (registered) {
        this.disableAutotype();
      }
      this.autotypeKeyboardShortcut = keyboardShortcut;
      if (registered) {
        this.enableAutotype();
      }
    } else {
      this.logService.debug(
        "setKeyboardShortcut() called but shortcut is not different from current.",
      );
    }
  }

  private async doAutotype(
    vaultData: AutotypeVaultData,
    expectedWindowTitle: string,
    keyboardShortcut: string[],
  ) {
    // On non-macOS platforms, re-verify the foreground window title before typing.
    // On macOS, `getForegroundWindowTitle()` already captured the focused PID, AX window
    // identity, and title at shortcut press, and `typeInput()` atomically validates and
    // consumes that snapshot before typing, after waiting for modifiers, and after Tab.
    if (process.platform !== "darwin") {
      let currentWindowTitle: string;
      try {
        currentWindowTitle = autotype_mvp.getForegroundWindowTitle();
      } catch (error) {
        const message = this.formatNativeError(error);
        this.logService.error(message);
        this.reportAutotypeError(message);
        return;
      }

      if (
        !stringIsNotUndefinedNullAndEmpty(currentWindowTitle) ||
        currentWindowTitle !== expectedWindowTitle
      ) {
        const message =
          "Autotype cancelled: the focused window changed since the keyboard shortcut was pressed.";
        this.logService.error(message);
        this.reportAutotypeError(message);
        return;
      }
    }

    const TAB = "\t";
    const inputPattern = vaultData.username + TAB + vaultData.password;
    const inputArray = new Array<number>(inputPattern.length);

    for (let i = 0; i < inputPattern.length; i++) {
      inputArray[i] = inputPattern.charCodeAt(i);
    }

    try {
      await autotype_mvp.typeInput(inputArray, keyboardShortcut);
    } catch (error) {
      const message = this.formatNativeError(error);
      this.logService.error(message);
      this.reportAutotypeError(message);
    }
  }

  private maybePromptMacAccessibility(forcePrompt: boolean) {
    if (
      process.platform !== "darwin" ||
      typeof systemPreferences?.isTrustedAccessibilityClient !== "function"
    ) {
      return;
    }

    if (systemPreferences.isTrustedAccessibilityClient(false)) {
      return;
    }

    if (forcePrompt || !this.hasPromptedAccessibility) {
      this.hasPromptedAccessibility = true;
      systemPreferences.isTrustedAccessibilityClient(true);
    }
  }

  private formatNativeError(error: unknown): string {
    if (error instanceof Error && stringIsNotUndefinedNullAndEmpty(error.message)) {
      return error.message;
    }
    return "Autotype cancelled due to an unexpected native error.";
  }

  private reportAutotypeError(message: string) {
    if (this.windowMain.win != null && !this.windowMain.win.isDestroyed()) {
      this.windowMain.win.webContents.send("messagingService", {
        command: "showToast",
        type: "error",
        title: "Autotype",
        text: message,
      });
    }
  }
}
