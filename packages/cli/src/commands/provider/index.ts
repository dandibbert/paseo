import { Command } from "commander";
import { runLsCommand } from "./ls.js";
import { runModelsCommand } from "./models.js";
import { runDiagnosticCommand } from "./diagnostic.js";
import { runInstallAntigravity } from "./install-antigravity.js";
import { runImportT3Antigravity } from "./import-t3-antigravity.js";
import { withOutput } from "../../output/index.js";
import {
  addJsonAndDaemonHostOptions,
  addJsonOption,
  addLocalDaemonOptions,
} from "../../utils/command-options.js";

export function createProviderCommand(): Command {
  const provider = new Command("provider").description("Manage agent providers");

  addJsonAndDaemonHostOptions(
    provider.command("ls").description("List available providers and status"),
  ).action(withOutput(runLsCommand));

  addJsonAndDaemonHostOptions(
    provider
      .command("models")
      .description("List models for a provider")
      .argument("<provider>", "Provider name (claude, codex, opencode)")
      .option("--thinking", "Include thinking option IDs for each model"),
  ).action(withOutput(runModelsCommand));

  addJsonAndDaemonHostOptions(
    provider
      .command("diagnostic")
      .description("Show provider installation, environment, and availability diagnostics")
      .argument("<provider>", "Provider name"),
  ).action(withOutput(runDiagnosticCommand));

  addJsonOption(
    addLocalDaemonOptions(
      provider
        .command("import-t3-antigravity")
        .description("Import local T3 Antigravity profiles into Paseo")
        .option("--t3-state-dir <path>", "Directory containing T3 settings.json")
        .option("--with-history", "Import resumable native AGY sessions from T3"),
    ),
  ).action(
    withOutput((options: Parameters<typeof runImportT3Antigravity>[0], _command: Command) =>
      runImportT3Antigravity(options),
    ),
  );

  addJsonOption(
    addLocalDaemonOptions(
      provider
        .command("install-antigravity")
        .description("Install and select a verified Antigravity CLI release")
        .argument("[provider]", "Native Antigravity account (defaults to antigravity)")
        .option("--release <tag>", "Pin a GitHub release version"),
    ),
  ).action(
    withOutput(
      (
        id: string | undefined,
        options: Parameters<typeof runInstallAntigravity>[1],
        _command: Command,
      ) => runInstallAntigravity(id, options),
    ),
  );

  return provider;
}
