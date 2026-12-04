// Plan2Code Web Console - the native folder picker behind Workspace's Browse…
//
// A port of the launcher's picker (src/launcher/plan2code.js). The launcher
// is self-contained CommonJS copied alone to ~/.plan2code/bin/, and this
// console is ESM bundled into every skill, so the two cannot share a module:
// this is a copy, and a drift test in scripts/test-web-console-logic.mjs fails the
// moment the launcher's picker changes without it. The prompt is a parameter
// here rather than the launcher's constant.
//
// Always spawned asynchronously: spawnSync would freeze the server's polling,
// chat and wait for as long as the dialog stayed open.
//
// Node built-ins only.

import path from "node:path";
import { spawn } from "node:child_process";

import { findAgent } from "./agent-lookup.mjs";

// How much of the picker's stderr is kept: the end is where osascript names
// its error.
const STDERR_TAIL_BYTES = 2048;

export const WORKSPACE_PICKER_PROMPT = "Choose a folder to add to the workspace";

// Copied verbatim from src/launcher/plan2code.js; see the drift test.
export const WINDOWS_PICKER_SOURCE = `
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class Plan2CodeFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
  private class FileOpenDialog {}

  [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr owner);
    void SetFileTypes(uint count, IntPtr specs);
    void SetFileTypeIndex(uint index);
    void GetFileTypeIndex(out uint index);
    void Advise(IntPtr events, out uint cookie);
    void Unadvise(uint cookie);
    void SetOptions(uint options);
    void GetOptions(out uint options);
    void SetDefaultFolder(IShellItem item);
    void SetFolder(IShellItem item);
    void GetFolder(out IShellItem item);
    void GetCurrentSelection(out IShellItem item);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
    void GetResult(out IShellItem item);
  }

  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler(IntPtr bindContext, ref Guid handler, ref Guid iid, out IntPtr result);
    void GetParent(out IShellItem parent);
    void GetDisplayName(uint form, [MarshalAs(UnmanagedType.LPWStr)] out string name);
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  private static extern void SHCreateItemFromParsingName(string path, IntPtr bindContext, ref Guid iid, out IShellItem item);

  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr FindWindow(string className, string title);

  [DllImport("user32.dll")]
  private static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int w, int h, uint flags);

  [DllImport("user32.dll")]
  private static extern bool SetForegroundWindow(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern int GetSystemMetrics(int index);

  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hWnd);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern void SwitchToThisWindow(IntPtr hWnd, bool altTab);

  [DllImport("user32.dll")]
  private static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

  private const uint FOS_PICKFOLDERS = 0x20;
  private const uint FOS_FORCEFILESYSTEM = 0x40;
  private const uint FOS_PATHMUSTEXIST = 0x800;
  private const uint SIGDN_FILESYSPATH = 0x80058000;
  private const int ERROR_CANCELLED = unchecked((int)0x800704C7);

  // Windows refuses SetForegroundWindow from a background process (this one is spawned
  // by the detached console server), so the dialog opened behind the browser. A tap of
  // Alt counts as input from this process and lifts the lock for the call after it. The
  // topmost flag below is ignored by this dialog (SetWindowPos succeeds, the bit stays
  // off), so taking the foreground is what puts it in front.
  private static void Raise(string title) {
    IntPtr hwnd = IntPtr.Zero;
    for (int i = 0; i < 200; i++) {
      hwnd = FindWindow(null, title);
      if (hwnd != IntPtr.Zero && IsWindowVisible(hwnd)) break;
      hwnd = IntPtr.Zero;
      Thread.Sleep(50);
    }
    if (hwnd == IntPtr.Zero) return;
    int w = Math.Min(1100, GetSystemMetrics(0) - 80);
    int h = Math.Min(750, GetSystemMetrics(1) - 80);
    int x = (GetSystemMetrics(0) - w) / 2 + 40;
    int y = (GetSystemMetrics(1) - h) / 2 + 40;
    SetWindowPos(hwnd, new IntPtr(-1), x, y, w, h, 0x40);
    for (int i = 0; i < 20 && GetForegroundWindow() != hwnd; i++) {
      keybd_event(0x12, 0, 0, UIntPtr.Zero);
      keybd_event(0x12, 0, 2, UIntPtr.Zero);
      SetForegroundWindow(hwnd);
      SwitchToThisWindow(hwnd, true);
      Thread.Sleep(100);
    }
  }

  public static string Pick(IntPtr owner, string title, string start) {
    IFileOpenDialog dialog = (IFileOpenDialog)new FileOpenDialog();
    try {
      uint options;
      dialog.GetOptions(out options);
      dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
      dialog.SetTitle(title);
      if (!string.IsNullOrEmpty(start)) {
        try {
          Guid iid = typeof(IShellItem).GUID;
          IShellItem folder;
          SHCreateItemFromParsingName(start, IntPtr.Zero, ref iid, out folder);
          dialog.SetFolder(folder);
        } catch (Exception) {}
      }
      Thread raiser = new Thread(delegate() { Raise(title); });
      raiser.IsBackground = true;
      raiser.Start();
      int hr = dialog.Show(owner);
      if (hr == ERROR_CANCELLED) return null;
      Marshal.ThrowExceptionForHR(hr);
      IShellItem result;
      dialog.GetResult(out result);
      string path;
      result.GetDisplayName(SIGDN_FILESYSPATH, out path);
      return path;
    } finally {
      Marshal.ReleaseComObject(dialog);
    }
  }
}
`;

/**
 * The native folder picker for this OS, as a command to run: it prints the
 * chosen folder, or nothing when the person cancels. Null when this OS has no
 * picker we can drive.
 */
export function pickerCommand(start, prompt, { platform = process.platform } = {}) {
  if (platform === "win32") {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "try {",
      "  [Console]::OutputEncoding = [Text.Encoding]::UTF8",
      "  Add-Type -AssemblyName System.Windows.Forms",
      "  [System.Windows.Forms.Application]::EnableVisualStyles()",
      // A TopMost owner keeps the dialog in front of the console window that launched it.
      "  $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }",
      "  try {",
      "    Add-Type -TypeDefinition $env:PLAN2CODE_PICKER_SOURCE",
      "    $picked = [Plan2CodeFolderPicker]::Pick($owner.Handle, $env:PLAN2CODE_PICKER_PROMPT, $env:PLAN2CODE_PICKER_START)",
      "  } catch {",
      // Add-Type is blocked under Constrained Language Mode and some AppLocker policies; the
      // old tree dialog still works there.
      "    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
      "    $dialog.Description = $env:PLAN2CODE_PICKER_PROMPT",
      "    $dialog.SelectedPath = $env:PLAN2CODE_PICKER_START",
      "    $picked = if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $dialog.SelectedPath } else { $null }",
      "  }",
      "  if ($picked) { $picked }",
      "} catch { exit 3 }",
    ].join("\n");
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      env: {
        PLAN2CODE_PICKER_PROMPT: prompt,
        PLAN2CODE_PICKER_START: start,
        PLAN2CODE_PICKER_SOURCE: WINDOWS_PICKER_SOURCE,
      },
    };
  }

  if (platform === "darwin") {
    return {
      command: "osascript",
      args: [
        "-e",
        "on run argv",
        "-e",
        `POSIX path of (choose folder with prompt "${prompt}" default location (POSIX file (item 1 of argv)))`,
        "-e",
        "end run",
        start,
      ],
    };
  }

  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return null;
  // findAgent is the shared "is this command on PATH" check (agent-lookup.mjs).
  if (findAgent({ command: "zenity" }).state === "found") {
    return {
      command: "zenity",
      args: ["--file-selection", "--directory", `--title=${prompt}`, `--filename=${start}${path.sep}`],
    };
  }
  if (findAgent({ command: "kdialog" }).state === "found") {
    return { command: "kdialog", args: ["--title", prompt, "--getexistingdirectory", start] };
  }
  return null;
}

/**
 * What a finished picker means: `{ path }` for a pick, `{ cancelled: true }`
 * when the person closed it, `{ error }` when the picker itself failed.
 * Pickers exit 0 or 1 with nothing printed when canceled, but osascript also
 * exits 1 when it fails, so on macOS an exit 1 is a cancel only when stderr
 * carries its "User canceled" number, -128.
 */
export function pickerOutcome(code, stdout, stderr, platform = process.platform) {
  const folder = String(stdout || "").trim();
  if (code === 0 && folder) return { path: path.resolve(folder) };
  if (!folder && code === 0) return { cancelled: true };
  if (!folder && code === 1 && (platform !== "darwin" || String(stderr || "").includes("(-128)"))) return { cancelled: true };
  return { error: "picker-failed" };
}

/**
 * Show the picker and settle on what the person did (see pickerOutcome), or
 * `{ error }` when this OS has no picker or it could not start.
 */
export function pickFolder(start, prompt, { spawnImpl = spawn, platform = process.platform } = {}) {
  const picker = pickerCommand(start, prompt, { platform });
  if (!picker) return Promise.resolve({ error: "picker-failed" });
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawnImpl(picker.command, picker.args, {
        env: { ...process.env, ...(picker.env || {}) },
        // stderr is piped only on macOS, where osascript's (-128) there is
        // what tells a cancel from a failure, and is always read, keeping
        // only its end: a pipe nobody reads fills up and blocks a chatty
        // picker before it can exit. Elsewhere it is not needed.
        stdio: ["ignore", "pipe", platform === "darwin" ? "pipe" : "ignore"],
        windowsHide: true,
      });
    } catch {
      return settle({ error: "picker-failed" });
    }
    let stdout = "";
    if (child.stdout) {
      child.stdout.setEncoding?.("utf8");
      child.stdout.on("data", (chunk) => (stdout += chunk));
    }
    let stderr = "";
    if (child.stderr) {
      child.stderr.setEncoding?.("utf8");
      child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-STDERR_TAIL_BYTES)));
    }
    child.on("error", () => settle({ error: "picker-failed" }));
    child.on("close", (code) => settle(pickerOutcome(code, stdout, stderr, platform)));
  });
}
