import { execFile } from 'node:child_process'
import os from 'node:os'

/** Error raised when the native project-folder chooser cannot be started. */
export class WorkspaceFolderPickError extends Error {
  readonly status: number

  constructor(message: string, status = 500) {
    super(message)
    this.name = 'WorkspaceFolderPickError'
    this.status = status
  }
}

export interface WorkspaceFolderPickerCommand {
  command: string
  args: string[]
}

type PickerOutput = string | Buffer

function textOutput(value: PickerOutput): string {
  return typeof value === 'string' ? value : value.toString('utf8')
}

function isMacFolderPickerCancellation(stderr: string): boolean {
  // osascript currently writes exactly this diagnostic for choosing Cancel.
  // Keep the complete diagnostic anchored so an unrelated failure mentioning
  // "-128" or "User canceled" cannot be mistaken for a normal cancellation.
  return /^\s*(?:\d+:\d+:\s*)?(?:execution error:\s*)?user cancel(?:ed|led)\.?\s*\(-128\)\s*$/iu.test(stderr.trim())
}

/**
 * Interpret the native picker's process result.  A selected path is valid only
 * when the child exited successfully; otherwise a broken picker must not be
 * hidden by stale or partial stdout.  The function is exported for focused
 * regression tests without opening a native dialog.
 */
export function workspaceFolderPickerResult(
  platform: NodeJS.Platform,
  error: unknown,
  stdout: PickerOutput,
  stderr: PickerOutput = '',
): string | null {
  const selected = textOutput(stdout).trim()
  const diagnostics = textOutput(stderr)
  if (error) {
    if (platform === 'darwin' && isMacFolderPickerCancellation(diagnostics)) return null
    throw new WorkspaceFolderPickError('Could not open the project-folder picker')
  }
  return selected || null
}

// Windows PowerShell 5.1 ships with the legacy WinForms folder tree. Use the
// Common Item Dialog directly; no additional .NET runtime or package is needed.
// https://learn.microsoft.com/windows/win32/shell/common-file-dialog
const windowsFolderScript = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace CanAI.NativeFolder {
    // IUnknown vtable order follows IModalWindow + IFileDialog in shobjidl_core.h.
    [ComImport, Guid("42F85136-DB7E-439C-85F1-E4075D135FC8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileDialog {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(uint count, IntPtr filters);
        void SetFileTypeIndex(uint index);
        void GetFileTypeIndex(out uint index);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder(IShellItem folder);
        void SetFolder(IShellItem folder);
        void GetFolder(out IShellItem folder);
        void GetCurrentSelection(out IShellItem selection);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetFileName(out IntPtr name);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void GetResult(out IShellItem item);
        void AddPlace(IShellItem folder, uint alignment);
        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string extension);
        void Close(int result);
        void SetClientGuid(ref Guid guid);
        void ClearClientData();
        void SetFilter(IntPtr filter);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem {
        void BindToHandler(IntPtr context, ref Guid handler, ref Guid iid, out IntPtr result);
        void GetParent(out IShellItem parent);
        void GetDisplayName(uint kind, out IntPtr name);
        void GetAttributes(uint mask, out uint attributes);
        void Compare(IShellItem other, uint hint, out int order);
    }

    public static class Picker {
        public static string Choose() {
            const uint FOS_PICKFOLDERS = 0x20;
            const uint FOS_FORCEFILESYSTEM = 0x40;
            const uint FOS_PATHMUSTEXIST = 0x800;
            const uint FOS_NOCHANGEDIR = 0x8;
            const uint FOS_DONTADDTORECENT = 0x2000000;
            const uint SIGDN_FILESYSPATH = 0x80058000;
            object instance = null;
            IShellItem result = null;
            IntPtr name = IntPtr.Zero;
            try {
                instance = Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7"), true));
                IFileDialog dialog = (IFileDialog)instance;
                uint options;
                dialog.GetOptions(out options);
                dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR | FOS_DONTADDTORECENT);
                dialog.SetTitle("Choose a CanAI project folder");
                int status = dialog.Show(IntPtr.Zero);
                if (status == unchecked((int)0x800704C7)) return null; // ERROR_CANCELLED
                Marshal.ThrowExceptionForHR(status);
                dialog.GetResult(out result);
                result.GetDisplayName(SIGDN_FILESYSPATH, out name);
                return Marshal.PtrToStringUni(name);
            } finally {
                if (name != IntPtr.Zero) Marshal.FreeCoTaskMem(name);
                if (result != null) Marshal.ReleaseComObject(result);
                if (instance != null) Marshal.ReleaseComObject(instance);
            }
        }
    }
}
'@
[Console]::WriteLine([CanAI.NativeFolder.Picker]::Choose())
`

/**
 * Build the platform-native folder chooser command.  The path never comes from
 * a browser field: the process below is the only production source of a
 * folder-selection token.
 */
export function workspaceFolderPickerCommand(platform: NodeJS.Platform): WorkspaceFolderPickerCommand {
  if (platform === 'win32') {
    return { command: 'powershell.exe', args: ['-NoProfile', '-STA', '-Command', windowsFolderScript] }
  }
  if (platform === 'darwin') {
    return {
      command: 'osascript',
      args: ['-e', 'POSIX path of (choose folder with prompt "Choose a CanAI project folder")'],
    }
  }
  throw new WorkspaceFolderPickError('The native project-folder picker is unavailable on this device', 503)
}

/**
 * Show the native chooser.  Empty output is a normal cancellation and is
 * represented by null; callers decide whether a cancellation is an error.
 */
export function pickWorkspaceFolder(platform: NodeJS.Platform = os.platform()): Promise<string | null> {
  const { command, args } = workspaceFolderPickerCommand(platform)
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 300_000, maxBuffer: 1_000_000, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      try { resolve(workspaceFolderPickerResult(platform, error, stdout, stderr)) }
      catch (cause) { reject(cause) }
    })
  })
}
