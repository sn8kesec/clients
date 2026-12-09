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

export class MainDesktopAutotypeMvpService {
  private autotypeKeyboardShortcut: AutotypeKeyboardShortcut;

  // Single-use pending request created when the autotype keyboard shortcut fires.
  // Cleared when consumed, on error, or when autotype is disabled/reconfigured so stale
  // renderer replies cannot execute against a later shortcut or after autotype is disabled.
  private pendingRequestId: string | null = null;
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

    ipcMain.on(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE, (event, vaultData: AutotypeExecuteRequest) => {
      if (process.platform !== "darwin") {
        if (
          stringIsNotUndefinedNullAndEmpty(vaultData.username) &&
          stringIsNotUndefinedNullAndEmpty(vaultData.password)
        ) {
          this.doAutotype(vaultData, this.autotypeKeyboardShortcut.getArrayFormat());
        }
        return;
      }

      if (event.sender !== this.windowMain.win?.webContents) {
        return;
      }

      if (
        this.pendingRequestId == null ||
        vaultData?.requestId == null ||
        vaultData.requestId !== this.pendingRequestId
      ) {
        this.logService.error(
          "Autotype cancelled: no matching pending autotype request for this reply.",
        );
        return;
      }

      this.pendingRequestId = null;

      if (
        typeof vaultData.username === "string" &&
        typeof vaultData.password === "string" &&
        stringIsNotUndefinedNullAndEmpty(vaultData.username) &&
        stringIsNotUndefinedNullAndEmpty(vaultData.password)
      ) {
        if (vaultData.username.includes("\t") || vaultData.password.includes("\t")) {
          const message =
            "Autotype cancelled: usernames and passwords cannot contain tab characters.";
          this.logService.error(message);
          this.reportAutotypeError(message);
          return;
        }
        this.doAutotype(vaultData, this.autotypeKeyboardShortcut.getArrayFormat());
      }
    });

    ipcMain.on(
      AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR,
      (event, matchError: AutotypeMatchError) => {
        if (process.platform !== "darwin") {
          this.logService.debug(
            AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR,
            "No match for window: " + matchError.windowTitle,
          );
          this.logService.error(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR, matchError.errorMessage);
          return;
        }

        if (event.sender !== this.windowMain.win?.webContents) {
          return;
        }

        if (matchError?.requestId == null || this.pendingRequestId === matchError.requestId) {
          this.pendingRequestId = null;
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
    if (process.platform === "darwin") {
      this.pendingRequestId = null;
      autotype_mvp.cancelPendingInput();
    }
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
          if (process.platform !== "darwin") {
            const windowTitle = autotype_mvp.getForegroundWindowTitle();
            this.windowMain.win.webContents.send(AUTOTYPE_MVP_IPC_CHANNELS.LISTEN, {
              windowTitle,
            });
            return;
          }

          let windowTitle: string;
          try {
            windowTitle = autotype_mvp.getForegroundWindowTitle();
          } catch (error) {
            this.pendingRequestId = null;
            const message = this.formatNativeError(error);
            this.logService.error(message);
            this.maybePromptMacAccessibility(true);
            this.reportAutotypeError(message);
            return;
          }

          if (!stringIsNotUndefinedNullAndEmpty(windowTitle)) {
            this.pendingRequestId = null;
            const message = "Autotype cancelled: could not read the focused window title.";
            this.logService.error(message);
            this.reportAutotypeError(message);
            return;
          }

          const requestId = randomUUID();
          this.pendingRequestId = requestId;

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

  private doAutotype(vaultData: AutotypeVaultData, keyboardShortcut: string[]) {
    const TAB = "\t";
    const inputPattern = vaultData.username + TAB + vaultData.password;
    const inputArray = new Array<number>(inputPattern.length);

    for (let i = 0; i < inputPattern.length; i++) {
      inputArray[i] = inputPattern.charCodeAt(i);
    }

    if (process.platform !== "darwin") {
      autotype_mvp.typeInput(inputArray, keyboardShortcut);
      return;
    }

    void this.typeMacInput(inputArray, keyboardShortcut);
  }

  private async typeMacInput(input: number[], keyboardShortcut: string[]) {
    try {
      await autotype_mvp.typeInputAsync(input, keyboardShortcut);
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
