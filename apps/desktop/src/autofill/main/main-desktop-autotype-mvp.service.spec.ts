/* eslint-disable @typescript-eslint/no-unsafe-function-type */

// MVP, delete with PM-41067

import { TestBed } from "@angular/core/testing";
import { globalShortcut, ipcMain, systemPreferences } from "electron";

import { autotype_mvp } from "@bitwarden/desktop-napi";
import { LogService } from "@bitwarden/logging";

import { WindowMain } from "../../main/window.main";
import { AutotypeConfig } from "../models/autotype-config";
import { AutotypeMatchError } from "../models/autotype-errors";
import { AutotypeExecuteRequest } from "../models/autotype-vault-data";
import { AUTOTYPE_MVP_IPC_CHANNELS } from "../models/ipc-channels";
import { AutotypeKeyboardShortcut } from "../models/main-autotype-keyboard-shortcut";

import { MainDesktopAutotypeMvpService } from "./main-desktop-autotype-mvp.service";

// Mock electron modules
jest.mock("electron", () => ({
  ipcMain: {
    on: jest.fn(),
    removeAllListeners: jest.fn(),
  },
  globalShortcut: {
    register: jest.fn(),
    unregister: jest.fn(),
    isRegistered: jest.fn(),
  },
  systemPreferences: {
    isTrustedAccessibilityClient: jest.fn().mockReturnValue(true),
  },
  protocol: {
    registerSchemesAsPrivileged: jest.fn(),
  },
}));

// Mock desktop-napi
jest.mock("@bitwarden/desktop-napi", () => ({
  autotype_mvp: {
    getForegroundWindowTitle: jest.fn(),
    cancelPendingInput: jest.fn(),
    typeInput: jest.fn(),
    typeInputAsync: jest.fn().mockResolvedValue(undefined),
  },
}));

// Mock AutotypeKeyboardShortcut
jest.mock("../models/main-autotype-keyboard-shortcut", () => ({
  AutotypeKeyboardShortcut: jest.fn().mockImplementation(() => ({
    set: jest.fn().mockReturnValue(true),
    getElectronFormat: jest.fn().mockReturnValue("Control+Alt+B"),
    getArrayFormat: jest.fn().mockReturnValue(["Control", "Alt", "B"]),
  })),
}));

describe("MainDesktopAutotypeMvpService", () => {
  let service: MainDesktopAutotypeMvpService;
  let mockLogService: jest.Mocked<LogService>;
  let mockWindowMain: jest.Mocked<WindowMain>;
  let ipcHandlers: Map<string, Function>;
  const originalPlatform = process.platform;

  const setPlatform = (platform: NodeJS.Platform) => {
    Object.defineProperty(process, "platform", {
      value: platform,
      configurable: true,
    });
  };

  beforeEach(() => {
    setPlatform("darwin");

    // Track IPC handlers
    ipcHandlers = new Map();
    (ipcMain.on as jest.Mock).mockImplementation((channel: string, handler: Function) => {
      ipcHandlers.set(channel, handler);
    });

    // Mock LogService
    mockLogService = {
      debug: jest.fn(),
      error: jest.fn(),
      info: jest.fn(),
      warning: jest.fn(),
    } as any;

    // Mock WindowMain with webContents
    mockWindowMain = {
      win: {
        isDestroyed: jest.fn().mockReturnValue(false),
        webContents: {
          send: jest.fn(),
        },
      },
    } as any;

    // Reset all mocks
    jest.clearAllMocks();
    (globalShortcut.isRegistered as jest.Mock).mockReturnValue(false);
    (globalShortcut.register as jest.Mock).mockReturnValue(true);
    (systemPreferences.isTrustedAccessibilityClient as jest.Mock).mockReturnValue(true);

    TestBed.configureTestingModule({
      providers: [
        { provide: LogService, useValue: mockLogService },
        { provide: WindowMain, useValue: mockWindowMain },
      ],
    });

    // Create service manually since it doesn't use Angular DI
    service = new MainDesktopAutotypeMvpService(mockLogService, mockWindowMain);
  });

  afterEach(() => {
    ipcHandlers.clear(); // Clear handler map
    service.dispose();
    setPlatform(originalPlatform);
  });

  describe("constructor", () => {
    it("should create service", () => {
      expect(service).toBeTruthy();
    });

    it("should initialize keyboard shortcut", () => {
      expect(service.autotypeKeyboardShortcut).toBeDefined();
    });

    it("should register IPC handlers", () => {
      expect(ipcMain.on).toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE,
        expect.any(Function),
      );
      expect(ipcMain.on).toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.CONFIGURE,
        expect.any(Function),
      );
      expect(ipcMain.on).toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE,
        expect.any(Function),
      );
      expect(ipcMain.on).toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR,
        expect.any(Function),
      );
    });
  });

  describe("TOGGLE handler", () => {
    it("should enable autotype when toggle is true", () => {
      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);

      toggleHandler({}, true);

      expect(globalShortcut.register).toHaveBeenCalled();
      expect(mockLogService.debug).toHaveBeenCalledWith("Autotype enabled.");
    });

    it("should disable autotype when toggle is false", () => {
      (globalShortcut.isRegistered as jest.Mock).mockReturnValue(true);
      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);

      toggleHandler({}, false);

      expect(globalShortcut.unregister).toHaveBeenCalled();
      expect(mockLogService.debug).toHaveBeenCalledWith("Autotype disabled.");
    });
  });

  describe("CONFIGURE handler", () => {
    it("should update keyboard shortcut with valid configuration", () => {
      const config: AutotypeConfig = {
        keyboardShortcut: ["Control", "Alt", "A"],
      };

      const mockNewShortcut = {
        set: jest.fn().mockReturnValue(true),
        getElectronFormat: jest.fn().mockReturnValue("Control+Alt+A"),
        getArrayFormat: jest.fn().mockReturnValue(["Control", "Alt", "A"]),
      };
      (AutotypeKeyboardShortcut as jest.Mock).mockReturnValue(mockNewShortcut);

      const configureHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.CONFIGURE);
      configureHandler({}, config);

      expect(mockNewShortcut.set).toHaveBeenCalledWith(config.keyboardShortcut);
    });

    it("should log error with invalid keyboard shortcut", () => {
      const config: AutotypeConfig = {
        keyboardShortcut: ["Invalid", "Keys"],
      };

      const mockNewShortcut = {
        set: jest.fn().mockReturnValue(false),
        getElectronFormat: jest.fn(),
        getArrayFormat: jest.fn(),
      };
      (AutotypeKeyboardShortcut as jest.Mock).mockReturnValue(mockNewShortcut);

      const configureHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.CONFIGURE);
      configureHandler({}, config);

      expect(mockLogService.error).toHaveBeenCalledWith(
        "Configure autotype failed: the keyboard shortcut is invalid.",
      );
    });

    it("should register new shortcut if one already registered", () => {
      (globalShortcut.isRegistered as jest.Mock)
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(false);

      const config: AutotypeConfig = {
        keyboardShortcut: ["Control", "Alt", "B"],
      };

      const mockNewShortcut = {
        set: jest.fn().mockReturnValue(true),
        getElectronFormat: jest.fn().mockReturnValue("Control+Alt+B"),
        getArrayFormat: jest.fn().mockReturnValue(["Control", "Alt", "B"]),
      };
      (AutotypeKeyboardShortcut as jest.Mock).mockReturnValue(mockNewShortcut);

      const configureHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.CONFIGURE);
      configureHandler({}, config);

      expect(globalShortcut.unregister).toHaveBeenCalled();
      expect(globalShortcut.register).toHaveBeenCalled();
    });

    it("should not change shortcut if it is the same", () => {
      const config: AutotypeConfig = {
        keyboardShortcut: ["Control", "Alt", "B"],
      };

      jest
        .spyOn(service.autotypeKeyboardShortcut, "getElectronFormat")
        .mockReturnValue("Control+Alt+B");

      (globalShortcut.isRegistered as jest.Mock).mockReturnValue(true);

      const configureHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.CONFIGURE);
      configureHandler({}, config);

      expect(mockLogService.debug).toHaveBeenCalledWith(
        "setKeyboardShortcut() called but shortcut is not different from current.",
      );
    });
  });

  // Simulates the keyboard shortcut and returns the issued single-use requestId.
  const pressAutotypeShortcut = (): string => {
    if ((globalShortcut.register as jest.Mock).mock.calls.length === 0) {
      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);
      toggleHandler({}, true);
    }

    const registeredCallback = (globalShortcut.register as jest.Mock).mock.calls[0][1];
    registeredCallback();

    const listenCalls = (mockWindowMain.win.webContents.send as jest.Mock).mock.calls.filter(
      ([channel]) => channel === AUTOTYPE_MVP_IPC_CHANNELS.LISTEN,
    );
    return listenCalls[listenCalls.length - 1]?.[1]?.requestId;
  };

  describe("EXECUTE handler", () => {
    it("uses the existing synchronous Windows handler without a request ID", () => {
      setPlatform("win32");
      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);

      executeHandler(
        { sender: mockWindowMain.win.webContents },
        { username: "testuser", password: "testpass" },
      );

      expect(autotype_mvp.typeInput).toHaveBeenCalledTimes(1);
      expect(autotype_mvp.typeInputAsync).not.toHaveBeenCalled();
    });

    it("should execute autotype with valid vault data and matching requestId", async () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");
      const requestId = pressAutotypeShortcut();

      const vaultData: AutotypeExecuteRequest = {
        requestId,
        username: "testuser",
        password: "testpass",
      };

      jest
        .spyOn(service.autotypeKeyboardShortcut, "getArrayFormat")
        .mockReturnValue(["Control", "Alt", "B"]);

      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      await executeHandler({ sender: mockWindowMain.win.webContents }, vaultData);

      expect(autotype_mvp.typeInputAsync).toHaveBeenCalledWith(expect.any(Array), [
        "Control",
        "Alt",
        "B",
      ]);
    });

    it("ignores replies from other renderers without consuming the request", () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Native login");
      const requestId = pressAutotypeShortcut();
      const errorHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR);
      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      const data = { requestId, username: "testuser", password: "testpass" };

      errorHandler({ sender: {} }, { requestId });
      executeHandler({ sender: {} }, data);
      expect(autotype_mvp.typeInputAsync).not.toHaveBeenCalled();

      executeHandler({ sender: mockWindowMain.win.webContents }, data);
      expect(autotype_mvp.typeInputAsync).toHaveBeenCalledTimes(1);
    });

    it("should consume the pending request so a second EXECUTE with the same requestId is rejected", () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");
      const requestId = pressAutotypeShortcut();

      const vaultData: AutotypeExecuteRequest = {
        requestId,
        username: "testuser",
        password: "testpass",
      };

      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      executeHandler({ sender: mockWindowMain.win.webContents }, vaultData);
      executeHandler({ sender: mockWindowMain.win.webContents }, vaultData);

      expect(autotype_mvp.typeInputAsync).toHaveBeenCalledTimes(1);
      expect(mockLogService.error).toHaveBeenCalledWith(
        "Autotype cancelled: no matching pending autotype request for this reply.",
      );
    });

    it("should reject a stale EXECUTE reply after a newer shortcut press", () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");
      const firstRequestId = pressAutotypeShortcut();
      pressAutotypeShortcut();

      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      executeHandler(
        { sender: mockWindowMain.win.webContents },
        { requestId: firstRequestId, username: "testuser", password: "testpass" },
      );

      expect(autotype_mvp.typeInputAsync).not.toHaveBeenCalled();
      expect(mockLogService.error).toHaveBeenCalledWith(
        "Autotype cancelled: no matching pending autotype request for this reply.",
      );
    });

    it("should invalidate a pending request when autotype is disabled", () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");
      const requestId = pressAutotypeShortcut();

      service.disableAutotype();

      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      executeHandler(
        { sender: mockWindowMain.win.webContents },
        { requestId, username: "testuser", password: "testpass" },
      );

      expect(autotype_mvp.typeInputAsync).not.toHaveBeenCalled();
      expect(mockLogService.error).toHaveBeenCalledWith(
        "Autotype cancelled: no matching pending autotype request for this reply.",
      );
    });

    it("reports a native refusal when the focused window changes", async () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");
      const requestId = pressAutotypeShortcut();
      (autotype_mvp.typeInputAsync as jest.Mock).mockRejectedValueOnce(
        new Error("Autotype cancelled: the focused window changed before typing."),
      );

      const vaultData: AutotypeExecuteRequest = {
        requestId,
        username: "testuser",
        password: "testpass",
      };

      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      executeHandler({ sender: mockWindowMain.win.webContents }, vaultData);
      await Promise.resolve();

      expect(autotype_mvp.getForegroundWindowTitle).toHaveBeenCalledTimes(1);
      expect(autotype_mvp.typeInputAsync).toHaveBeenCalledTimes(1);
      expect(mockLogService.error).toHaveBeenCalledWith(
        "Autotype cancelled: the focused window changed before typing.",
      );
      expect(mockWindowMain.win.webContents.send).toHaveBeenCalledWith("messagingService", {
        command: "showToast",
        type: "error",
        title: "Autotype",
        text: "Autotype cancelled: the focused window changed before typing.",
      });
    });

    it("should delegate target revalidation to native typeInput on macOS without overwriting the captured target", () => {
      setPlatform("darwin");
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Native Login");
      const requestId = pressAutotypeShortcut();

      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      executeHandler(
        { sender: mockWindowMain.win.webContents },
        { requestId, username: "user", password: "pass" },
      );

      expect(autotype_mvp.getForegroundWindowTitle).toHaveBeenCalledTimes(1);
      expect(autotype_mvp.typeInputAsync).toHaveBeenCalledTimes(1);
    });

    it("should catch and report native typeInput errors instead of throwing", async () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");
      (autotype_mvp.typeInputAsync as jest.Mock).mockImplementationOnce(() =>
        Promise.reject(new Error("Autotype cancelled: the focused element is not a text field.")),
      );
      const requestId = pressAutotypeShortcut();

      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      expect(() =>
        executeHandler(
          { sender: mockWindowMain.win.webContents },
          { requestId, username: "user", password: "pass" },
        ),
      ).not.toThrow();

      // The EXECUTE handler is fire-and-forget; let the rejection reach the catch block.
      await Promise.resolve();

      expect(mockLogService.error).toHaveBeenCalledWith(
        "Autotype cancelled: the focused element is not a text field.",
      );
      expect(mockWindowMain.win.webContents.send).toHaveBeenCalledWith("messagingService", {
        command: "showToast",
        type: "error",
        title: "Autotype",
        text: "Autotype cancelled: the focused element is not a text field.",
      });
    });

    it.each([
      ["username", "test\tuser", "testpass"],
      ["password", "testuser", "test\tpass"],
    ])("should reject a tab in the %s", (_field, username, password) => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");
      const requestId = pressAutotypeShortcut();
      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);

      executeHandler({ sender: mockWindowMain.win.webContents }, { requestId, username, password });

      const message = "Autotype cancelled: usernames and passwords cannot contain tab characters.";
      expect(autotype_mvp.typeInputAsync).not.toHaveBeenCalled();
      expect(mockLogService.error).toHaveBeenCalledWith(message);
      expect(mockWindowMain.win.webContents.send).toHaveBeenCalledWith("messagingService", {
        command: "showToast",
        type: "error",
        title: "Autotype",
        text: message,
      });
    });

    it("should not execute autotype with empty username", () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");
      const requestId = pressAutotypeShortcut();

      const vaultData: AutotypeExecuteRequest = {
        requestId,
        username: "",
        password: "testpass",
      };

      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      executeHandler({ sender: mockWindowMain.win.webContents }, vaultData);

      expect(autotype_mvp.typeInputAsync).not.toHaveBeenCalled();
    });

    it("should not execute autotype with empty password", () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");
      const requestId = pressAutotypeShortcut();

      const vaultData: AutotypeExecuteRequest = {
        requestId,
        username: "testuser",
        password: "",
      };

      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      executeHandler({ sender: mockWindowMain.win.webContents }, vaultData);

      expect(autotype_mvp.typeInputAsync).not.toHaveBeenCalled();
    });

    it("should format input with tab separator", () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");
      const requestId = pressAutotypeShortcut();

      const mockNewShortcut = {
        set: jest.fn().mockReturnValue(true),
        getElectronFormat: jest.fn().mockReturnValue("Control+Alt+B"),
        getArrayFormat: jest.fn().mockReturnValue(["Control", "Alt", "B"]),
      };

      (AutotypeKeyboardShortcut as jest.Mock).mockReturnValue(mockNewShortcut);

      const vaultData: AutotypeExecuteRequest = {
        requestId,
        username: "user",
        password: "pass",
      };

      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      executeHandler({ sender: mockWindowMain.win.webContents }, vaultData);

      // Verify the input array contains char codes for "user\tpass"
      const expectedPattern = "user\tpass";
      const expectedArray = Array.from(expectedPattern).map((c) => c.charCodeAt(0));

      expect(autotype_mvp.typeInputAsync).toHaveBeenCalledWith(expectedArray, [
        "Control",
        "Alt",
        "B",
      ]);
    });
  });

  describe("EXECUTION_ERROR handler", () => {
    it("should log autotype match errors", () => {
      const matchError: AutotypeMatchError = {
        windowTitle: "Test Window",
        errorMessage: "No matching vault item",
      };

      const errorHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR);
      errorHandler({ sender: mockWindowMain.win.webContents }, matchError);

      expect(mockLogService.debug).toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR,
        "No match for window: Test Window",
      );
      expect(mockLogService.error).toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR,
        "No matching vault item",
      );
    });

    it("should not throw on a malformed payload and log nothing", () => {
      const errorHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR);

      expect(() => errorHandler({ sender: mockWindowMain.win.webContents }, null)).not.toThrow();

      expect(mockLogService.debug).not.toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR,
        expect.anything(),
      );
      expect(mockLogService.error).not.toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR,
        expect.anything(),
      );
    });

    it("should invalidate a pending request that reports a matching requestId", () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");
      const requestId = pressAutotypeShortcut();

      const errorHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR);
      errorHandler(
        { sender: mockWindowMain.win.webContents },
        { requestId, windowTitle: "Notepad", errorMessage: "No matching item" },
      );

      const executeHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      executeHandler(
        { sender: mockWindowMain.win.webContents },
        { requestId, username: "user", password: "pass" },
      );

      expect(autotype_mvp.typeInputAsync).not.toHaveBeenCalled();
    });
  });

  describe("disableAutotype", () => {
    it("should unregister shortcut if registered", () => {
      (globalShortcut.isRegistered as jest.Mock).mockReturnValue(true);

      service.disableAutotype();

      expect(autotype_mvp.cancelPendingInput).toHaveBeenCalled();
      expect(globalShortcut.unregister).toHaveBeenCalled();
      expect(mockLogService.debug).toHaveBeenCalledWith("Autotype disabled.");
    });

    it("should log debug message if shortcut not registered", () => {
      (globalShortcut.isRegistered as jest.Mock).mockReturnValue(false);

      service.disableAutotype();

      expect(globalShortcut.unregister).not.toHaveBeenCalled();
      expect(mockLogService.debug).toHaveBeenCalledWith(
        "Autotype is not registered, implicitly disabled.",
      );
    });
  });

  describe("dispose", () => {
    it("should remove all IPC listeners", () => {
      service.dispose();

      expect(ipcMain.removeAllListeners).toHaveBeenCalledWith(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);
      expect(ipcMain.removeAllListeners).toHaveBeenCalledWith(AUTOTYPE_MVP_IPC_CHANNELS.CONFIGURE);
      expect(ipcMain.removeAllListeners).toHaveBeenCalledWith(AUTOTYPE_MVP_IPC_CHANNELS.EXECUTE);
      expect(ipcMain.removeAllListeners).toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.EXECUTION_ERROR,
      );
    });

    it("should disable autotype", () => {
      (globalShortcut.isRegistered as jest.Mock).mockReturnValue(true);

      service.dispose();

      expect(globalShortcut.unregister).toHaveBeenCalled();
    });
  });

  describe("enableAutotype (via TOGGLE handler)", () => {
    it("should register global shortcut", () => {
      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);

      toggleHandler({}, true);

      expect(globalShortcut.register).toHaveBeenCalledWith("Control+Alt+B", expect.any(Function));
    });

    it("should not register if already registered", () => {
      (globalShortcut.isRegistered as jest.Mock).mockReturnValue(true);
      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);

      toggleHandler({}, true);

      expect(globalShortcut.register).not.toHaveBeenCalled();
      expect(mockLogService.debug).toHaveBeenCalledWith(
        "Autotype is already enabled with this keyboard shortcut: Control+Alt+B",
      );
    });

    it("should log error if registration fails", () => {
      (globalShortcut.register as jest.Mock).mockReturnValue(false);
      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);

      toggleHandler({}, true);

      expect(mockLogService.error).toHaveBeenCalledWith("Failed to enable Autotype.");
    });

    it("should send window title and requestId to renderer on shortcut activation", () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("Notepad");

      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);
      toggleHandler({}, true);

      // Get the registered callback
      const registeredCallback = (globalShortcut.register as jest.Mock).mock.calls[0][1];
      registeredCallback();

      expect(autotype_mvp.getForegroundWindowTitle).toHaveBeenCalled();
      expect(mockWindowMain.win.webContents.send).toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.LISTEN,
        { requestId: expect.any(String), windowTitle: "Notepad" },
      );
    });

    it("should reject empty window titles on shortcut activation", () => {
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockReturnValue("");

      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);
      toggleHandler({}, true);

      const registeredCallback = (globalShortcut.register as jest.Mock).mock.calls[0][1];
      registeredCallback();

      expect(mockWindowMain.win.webContents.send).not.toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.LISTEN,
        expect.anything(),
      );
      expect(mockWindowMain.win.webContents.send).toHaveBeenCalledWith("messagingService", {
        command: "showToast",
        type: "error",
        title: "Autotype",
        text: "Autotype cancelled: could not read the focused window title.",
      });
    });

    it("does not request vault data when native capture rejects a browser target", () => {
      const message = "Autotype is unavailable in browser windows.";
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockImplementationOnce(() => {
        throw new Error(message);
      });

      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);
      toggleHandler({}, true);
      (globalShortcut.register as jest.Mock).mock.calls[0][1]();

      expect(mockWindowMain.win.webContents.send).not.toHaveBeenCalledWith(
        AUTOTYPE_MVP_IPC_CHANNELS.LISTEN,
        expect.anything(),
      );
      expect(mockWindowMain.win.webContents.send).toHaveBeenCalledWith("messagingService", {
        command: "showToast",
        type: "error",
        title: "Autotype",
        text: message,
      });
    });

    it("should catch native errors on shortcut activation and prompt Accessibility on macOS", () => {
      setPlatform("darwin");
      (systemPreferences.isTrustedAccessibilityClient as jest.Mock).mockReturnValue(false);
      (autotype_mvp.getForegroundWindowTitle as jest.Mock).mockImplementation(() => {
        throw new Error("The macOS Accessibility permission is required for Autotype.");
      });

      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);
      toggleHandler({}, true);

      expect(systemPreferences.isTrustedAccessibilityClient).toHaveBeenCalledWith(true);

      const registeredCallback = (globalShortcut.register as jest.Mock).mock.calls[0][1];
      expect(() => registeredCallback()).not.toThrow();

      expect(mockLogService.error).toHaveBeenCalledWith(
        "The macOS Accessibility permission is required for Autotype.",
      );
      expect(mockWindowMain.win.webContents.send).toHaveBeenCalledWith("messagingService", {
        command: "showToast",
        type: "error",
        title: "Autotype",
        text: "The macOS Accessibility permission is required for Autotype.",
      });
    });

    it("should not throw on shortcut activation if the window does not exist", () => {
      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);
      toggleHandler({}, true);

      mockWindowMain.win = null;

      // Get the registered callback
      const registeredCallback = (globalShortcut.register as jest.Mock).mock.calls[0][1];

      expect(() => registeredCallback()).not.toThrow();
      expect(autotype_mvp.getForegroundWindowTitle).not.toHaveBeenCalled();
      expect(mockLogService.debug).toHaveBeenCalledWith(
        "Autotype keyboard shortcut activated, but the main window does not exist.",
      );
    });

    it("should not send window title to renderer if the window is destroyed", () => {
      const toggleHandler = ipcHandlers.get(AUTOTYPE_MVP_IPC_CHANNELS.TOGGLE);
      toggleHandler({}, true);

      (mockWindowMain.win.isDestroyed as jest.Mock).mockReturnValue(true);

      // Get the registered callback
      const registeredCallback = (globalShortcut.register as jest.Mock).mock.calls[0][1];
      registeredCallback();

      expect(autotype_mvp.getForegroundWindowTitle).not.toHaveBeenCalled();
      expect(mockWindowMain.win.webContents.send).not.toHaveBeenCalled();
      expect(mockLogService.debug).toHaveBeenCalledWith(
        "Autotype keyboard shortcut activated, but the main window does not exist.",
      );
    });
  });
});
