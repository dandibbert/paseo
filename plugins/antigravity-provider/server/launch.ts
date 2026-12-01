import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

function agyDirectoryArgs(args: readonly string[]): string[] {
  return ["--gemini-dir", "--app-data-dir"].flatMap((flag) => {
    const aliases = [flag, flag.replaceAll("-", "_").replace(/^__/, "--")];
    const index = args.findLastIndex((arg) =>
      aliases.some((alias) => arg === alias || arg.startsWith(`${alias}=`)),
    );
    if (index === -1) return [];
    const argument = args[index];
    const equals = argument.indexOf("=");
    const value = equals === -1 ? args[index + 1] : argument.slice(equals + 1);
    if (!value || value.startsWith("--"))
      throw new Error(`Antigravity requires a value for ${flag}.`);
    return [flag, value];
  });
}

export function geminiDirectory(launch: ProviderLaunch): string {
  const args = agyDirectoryArgs(launch.args.slice(launch.args.indexOf("acp") + 1));
  const geminiIndex = args.indexOf("--gemini-dir");
  const profile = geminiIndex < 0 ? launch.env.GEMINI_HOME : args[geminiIndex + 1];
  const home = process.platform === "win32" ? launch.env.USERPROFILE : launch.env.HOME;
  const gemini = profile || path.join(home || homedir(), ".gemini");
  if (!path.isAbsolute(gemini)) {
    throw new Error("Antigravity --gemini-dir must be an absolute profile directory.");
  }
  return gemini;
}

export function profileDataDirectory(launch: ProviderLaunch): string | undefined {
  const args = agyDirectoryArgs(launch.args.slice(launch.args.indexOf("acp") + 1));
  const appIndex = args.indexOf("--app-data-dir");
  if (!launch.env.GEMINI_HOME && !args.includes("--gemini-dir") && appIndex < 0) return undefined;
  return path.join(geminiDirectory(launch), appIndex < 0 ? "antigravity-cli" : args[appIndex + 1]);
}

export async function prepareAgyLaunch(launch: ProviderLaunch): Promise<ProviderLaunch> {
  const args = [...launch.args];
  const env = { ...launch.env };
  const directories = agyDirectoryArgs(args.slice(args.indexOf("acp") + 1));
  if (env.GEMINI_HOME && !directories.includes("--gemini-dir")) {
    if (!path.isAbsolute(env.GEMINI_HOME)) {
      throw new Error("Antigravity GEMINI_HOME must be an absolute profile directory.");
    }
    args.push("--gemini-dir", env.GEMINI_HOME);
  }
  if (profileDataDirectory({ ...launch, args, env })) {
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  }
  const importedProfile = env.PASEO_AGY_IMPORTED_PROFILE === "1";
  const authMethod = env.PASEO_AGY_AUTH_METHOD;
  delete env.PASEO_AGY_IMPORTED_PROFILE;
  delete env.PASEO_AGY_AUTH_METHOD;
  delete env.PASEO_AGY_T3_RECORDS_DIR;
  if (importedProfile && env.GEMINI_HOME) {
    try {
      const privateEnv = await readFile(path.join(env.GEMINI_HOME, "paseo-env.json"), "utf8");
      const values = z.record(z.string(), z.string()).parse(JSON.parse(privateEnv));
      Object.assign(env, values);
    } catch {
      throw new Error("Antigravity profile environment is invalid. Check the imported profile.");
    }
  }
  const requiredKey = env.PASEO_AGY_API_KEY_ENV;
  const keyVariable =
    requiredKey || (authMethod === "agent-platform" && env.GEMINI_HOME ? "GOOGLE_API_KEY" : "");
  delete env.PASEO_AGY_API_KEY_ENV;
  if (keyVariable) {
    if (
      !env.GEMINI_HOME ||
      (keyVariable !== "GEMINI_API_KEY" && keyVariable !== "GOOGLE_API_KEY")
    ) {
      throw new Error("The Antigravity profile has an invalid API key configuration.");
    }
    try {
      const key = (await readFile(path.join(env.GEMINI_HOME, "paseo-api-key"), "utf8")).trim();
      if (!key) throw new Error("Missing key");
      env[keyVariable] = key;
    } catch (cause) {
      if (!requiredKey && (cause as NodeJS.ErrnoException).code === "ENOENT")
        return { ...launch, args, env };
      throw new Error(
        "The Antigravity profile API key is unavailable. Check the imported profile.",
        { cause },
      );
    }
  }
  return { ...launch, args, env };
}
