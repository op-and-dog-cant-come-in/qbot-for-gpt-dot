import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getWinappCliPath } from "@microsoft/winappcli/dist/winapp-cli-utils.js";
import type { WinappResult } from "@microsoft/winappcli";

const execute = promisify(execFile);
type Options = {
  window?: number;
  app?: string;
  selector?: string;
  type?: string;
  max?: number;
  value?: string;
  workflowId?: string;
  signal?: AbortSignal;
};

export function uiEnvironment(workflowId?: string) {
  const env: NodeJS.ProcessEnv = {
    WINAPP_UI_WORKFLOW_ID: workflowId,
    WINAPP_CLI_CALLER: "nodejs-package",
  };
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

// The 0.9.0 SDK's capture wrapper doesn't pass windowsHide. Keep its bundled
// executable and workflow grouping, and launch directly without a shell.
export function backgroundDriver(run = execute) {
  const exe = getWinappCliPath();
  const command =
    (verb: string) =>
    async (o: Options = {}): Promise<WinappResult> => {
      const args = ["ui", verb];
      if (o.selector !== undefined) args.push(o.selector);
      if (o.value !== undefined) args.push(o.value);
      if (o.app) args.push("--app", o.app);
      if (o.window) args.push("--window", String(o.window));
      if (o.type) args.push("--type", o.type);
      if (o.max) args.push("--max", String(o.max));
      args.push("--json", "--on", "local");
      const { stdout, stderr } = await run(exe, args, {
        encoding: "utf8",
        windowsHide: true,
        shell: false,
        env: uiEnvironment(o.workflowId),
        signal: o.signal,
        timeout: 10000,
        maxBuffer: 8 * 1024 * 1024,
      }).catch((err) => {
        // UIA search returns exit 1 with a valid empty matches array for e.g. popups.
        if (
          verb === "search" &&
          err.code === 1 &&
          typeof err.stdout === "string"
        ) {
          const result = JSON.parse(err.stdout);
          if (
            result.matchCount === 0 &&
            Array.isArray(result.matches) &&
            result.matches.length === 0
          )
            return { stdout: err.stdout as string, stderr: "" };
        }
        throw err;
      });
      return { stdout, stderr, exitCode: 0 };
    };
  return {
    uiListWindows: command("list-windows"),
    uiSearch: command("search"),
    uiGetValue: command("get-value"),
    uiSetValue: command("set-value"),
    uiInvoke: command("invoke"),
  };
}
