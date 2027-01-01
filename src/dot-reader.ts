import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Failure, check } from "./store.ts";

// Fixed UIA operations only. Requests arrive as data, never as PowerShell code.
const script = String.raw`
using namespace System.Windows.Automation
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes

function Is-Minimized($root) {
  $pattern = $null
  return ($root.TryGetCurrentPattern([WindowPattern]::Pattern, [ref]$pattern) -and
    $pattern.Current.WindowVisualState -eq [WindowVisualState]::Minimized)
}
function Find-Controls($root, $type) {
  $minimized = Is-Minimized $root
  $condition = [PropertyCondition]::new([AutomationElement]::ControlTypeProperty, [ControlType]::$type)
  if ($type -eq 'Button') {
    $names = [OrCondition]::new(
      [PropertyCondition]::new([AutomationElement]::NameProperty, '发送'),
      [PropertyCondition]::new([AutomationElement]::NameProperty, 'Send'))
    $condition = [AndCondition]::new($condition, $names)
  }
  foreach ($item in $root.FindAll([TreeScope]::Descendants, $condition)) {
    if ($item.Current.IsEnabled -and ($minimized -or !$item.Current.IsOffscreen)) { $item }
  }
}
function Test-Dot($root) {
  $docs = @(Find-Controls $root Document)
  return $docs.Count -eq 1 -and $docs[0].Current.Name.Trim() -eq 'Dot'
}
function Get-Windows {
  foreach ($process in [Diagnostics.Process]::GetProcessesByName('ChatGPT')) {
    try {
      $filter = [PropertyCondition]::new([AutomationElement]::ProcessIdProperty, $process.Id)
      [AutomationElement]::RootElement.FindAll([TreeScope]::Children, $filter)
    } finally { $process.Dispose() }
  }
}
function Invoke-DotRequest {
  $hit = $false
  if ($script:target) {
    try {
      $current = $script:target.Current
      $hit = $current.NativeWindowHandle -eq $script:hwnd -and $current.ProcessId -eq $script:owner -and (Test-Dot $script:target)
    } catch { $hit = $false }
  }
  if (!$hit) { $script:target = $null }
  # Keep the original multiple-Dot guard, including windows opened since capture.
  $windows = @(Get-Windows)
  if (!$windows.Count) { return @{error='WINAPP_NO_WINDOW'} }
  $found = $null
  foreach ($win in $windows) {
    if ($hit -and $win.Current.NativeWindowHandle -eq $script:hwnd -and $win.Current.ProcessId -eq $script:owner) {
      $candidate = $script:target
    } elseif (Test-Dot $win) { $candidate = $win }
    else { continue }
    if ($found) { return @{error='WINAPP_AMBIGUOUS'} }
    $found = $candidate
  }
  if (!$found) { return @{error='WINAPP_NOT_DOT'} }
  $hit = $hit -and [object]::ReferenceEquals($found, $script:target)
  $script:target = $found
  $script:hwnd = $found.Current.NativeWindowHandle
  $script:owner = $found.Current.ProcessId
  $edits = @(Find-Controls $found Edit)
  if ($edits.Count -ne 1) { return @{error='WINAPP_NO_EDITOR'} }
  $edit = $edits[0]
  if ($edit.Current.Name -cnotin '消息','Message' -or $edit.Current.ClassName.Split(' ') -cnotcontains 'ProseMirror') {
    return @{error='WINAPP_NO_EDITOR'}
  }
  $buttons = @(foreach ($b in Find-Controls $found Button) {
    if ($b.Current.Name -cin '发送','Send' -and $b.GetCurrentPropertyValue([AutomationElement]::IsInvokePatternAvailableProperty)) {
      $b
    }
  })
  $pattern = $edit.GetCurrentPattern([ValuePattern]::Pattern)
  $value = $pattern.Current
  if ($value.IsReadOnly) { return @{error='WINAPP_NO_EDITOR'} }
  if (!(Test-Dot $found)) { return @{error='WINAPP_NOT_DOT'} }
  $identity = $edit.GetRuntimeId() -join '.'
  if ($request.action -ne 'probe') {
    if (!$hit -or $request.window -ne $script:hwnd -or
        $request.identity -cne $identity -or !$request.text) { return @{error='WINAPP_CHANGED'} }
    $actual = $pattern.Current.Value -replace '\r?\n\z',''
    if ($request.action -eq 'write') {
      if ($actual -cnotin '','发送消息','Send a message' -or $buttons.Count) { return @{error='WINAPP_DRAFT'} }
      $pattern.SetValue([string]$request.text)
    } elseif ($request.action -eq 'invoke') {
      if ($actual -cne $request.text -or $buttons.Count -ne 1) { return @{error='WINAPP_CHANGED'} }
      $buttons[0].GetCurrentPattern([InvokePattern]::Pattern).Invoke()
    } else { return @{error='WINAPP_UNAVAILABLE'} }
    return @{done=$true}
  }
  return @{window=$script:hwnd; edit=$edit.Current.Name; identity=$identity;
    text=$value.Value; buttons=@(foreach ($button in $buttons) { $button.Current.Name });
    cached=$hit; minimized=(Is-Minimized $found)}
}
while ($line = [Console]::ReadLine()) {
  try {
    $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
    $result = Invoke-DotRequest
  }
  catch { $result = @{error='WINAPP_UNAVAILABLE'} }
  if ($result.error -and $result.error -ne 'WINAPP_NO_EDITOR') { $script:target = $null }
  [Console]::WriteLine(($result | ConvertTo-Json -Compress))
  $result = $null
  $request = $null
}
`;

export type Snapshot = {
  window: number;
  edit: string;
  identity: string;
  text: string;
  buttons: string[];
  cached: boolean;
  minimized: boolean;
};

type Command =
  | { action: "probe" }
  | {
      action: "write" | "invoke";
      window: number;
      identity: string;
      text: string;
    };

export function uiEnvironment() {
  const env: NodeJS.ProcessEnv = {};
  // No QQ credentials or SMTP settings in the UIA child process.
  for (const key of [
    "SystemRoot",
    "SystemDrive",
    "WINDIR",
    "PATH",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "ProgramData",
    "ProgramFiles",
    "PROCESSOR_ARCHITECTURE",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function powerShellPath() {
  return join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}
function launch() {
  const child = spawn(
    powerShellPath(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    {
      windowsHide: true,
      env: uiEnvironment(),
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const lines = createInterface({ input: child.stdout });
  let pending: ((line?: string) => void) | undefined;
  function close() {
    pending?.();
    child.kill();
  }
  child.on("error", () => pending?.());
  child.stdin.on("error", close);
  lines.on("close", () => pending?.());
  lines.on("line", (line) => pending?.(line));
  function request(signal: AbortSignal, command: Command) {
    return new Promise<Snapshot | void>((resolve, reject) => {
      check(
        !pending && !signal.aborted && child.stdin.writable,
        "WINAPP_UNAVAILABLE",
      );
      const timer = setTimeout(close, 8000);
      signal.addEventListener("abort", close, { once: true });
      pending = (line) => {
        pending = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", close);
        try {
          const data = JSON.parse(line ?? "");
          if (data.error) throw new Failure(data.error);
          if (command.action !== "probe") {
            check(data.done === true, "WINAPP_UNAVAILABLE");
            resolve();
            return;
          }
          check(
            Number.isSafeInteger(data.window) &&
              data.window > 0 &&
              typeof data.cached === "boolean" &&
              typeof data.minimized === "boolean" &&
              typeof data.identity === "string" &&
              data.identity &&
              ["消息", "Message"].includes(data.edit) &&
              typeof data.text === "string" &&
              Array.isArray(data.buttons) &&
              data.buttons.every((b: string) => ["发送", "Send"].includes(b)),
            "WINAPP_UNAVAILABLE",
          );
          resolve(data);
        } catch (e) {
          reject(e instanceof Failure ? e : new Failure("WINAPP_UNAVAILABLE"));
        }
      };
      child.stdin.write(
        Buffer.from(JSON.stringify(command)).toString("base64") + "\n",
      );
    });
  }
  return { request, close };
}

export function dotReader() {
  let worker: ReturnType<typeof launch> | undefined;
  function close() {
    worker?.close();
    worker = undefined;
  }
  async function probe(signal: AbortSignal) {
    try {
      const snapshot = await (worker ??= launch()).request(signal, {
        action: "probe",
      });
      check(snapshot, "WINAPP_UNAVAILABLE");
      return snapshot;
    } catch (e) {
      // Dot may temporarily hide its editor after a successful click.
      if (!(e instanceof Failure && e.message === "WINAPP_NO_EDITOR")) close();
      throw e;
    }
  }
  async function act(
    signal: AbortSignal,
    action: "write" | "invoke",
    snapshot: Snapshot,
    text: string,
  ) {
    check(worker, "WINAPP_UNAVAILABLE");
    await worker.request(signal, {
      action,
      window: snapshot.window,
      identity: snapshot.identity,
      text,
    });
  }
  return { probe, close, act };
}
