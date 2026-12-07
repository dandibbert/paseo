import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Logger } from "pino";
import type {
  AntigravityAccountsStatus,
  MutableDaemonConfigPatch,
} from "@getpaseo/protocol/messages";
import { z } from "zod";
import { findExecutable } from "../../executable-resolution/executable-resolution.js";
import { execCommand } from "../../utils/spawn.js";
import {
  listSharedItems,
  readSharedContentStatus,
  setSharedItemExcluded,
  syncSharedContent,
  type AntigravityAccountLayout,
} from "./antigravity-shared-content.js";

const DEFAULT_COMMAND = ["agy", "acp"];
const LAUNCH_SYNC_TIMEOUT_MS = 30_000;
const VERSION_TIMEOUT_MS = 5_000;

const providerEntrySchema = z
  .object({
    extends: z.string().optional(),
    label: z.string().optional(),
    command: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .passthrough();
type ProviderEntryLike = z.infer<typeof providerEntrySchema>;

function readEntry(value: unknown): ProviderEntryLike | undefined {
  const parsed = providerEntrySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export interface AntigravityAccountToolsConfig {
  get(): { providers: Record<string, unknown> };
  patch(patch: MutableDaemonConfigPatch): Promise<unknown>;
}

interface AccountEntry {
  provider: string;
  label: string;
  command: string[];
  layout: AntigravityAccountLayout;
}

function appDataArgument(command: readonly string[]) {
  for (let index = command.length - 1; index >= 0; index--) {
    const argument = command[index];
    if (argument === "--app-data-dir") return command[index + 1];
    if (argument.startsWith("--app-data-dir=")) return argument.slice("--app-data-dir=".length);
  }
  return undefined;
}

/**
 * Keeps isolated Antigravity accounts in step with the default account: which agy they run, and
 * the plugins, skills, rules and MCP servers they carry. See antigravity-shared-content.ts.
 */
export class AntigravityAccountTools {
  private static readonly instances = new WeakMap<object, AntigravityAccountTools>();

  /** One instance per config store, so the daemon and every session share its per-account locks. */
  static for(config: AntigravityAccountToolsConfig, logger: Logger): AntigravityAccountTools {
    let tools = AntigravityAccountTools.instances.get(config);
    if (!tools) {
      tools = new AntigravityAccountTools(config, logger);
      AntigravityAccountTools.instances.set(config, tools);
    }
    return tools;
  }

  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly config: AntigravityAccountToolsConfig,
    private readonly logger: Logger,
    private readonly home: string = homedir(),
  ) {}

  /** The default account's directory, the source of shared content. */
  sourceRoot(): string {
    const configured = readEntry(this.config.get().providers.antigravity)?.env?.GEMINI_HOME;
    return configured && path.isAbsolute(configured) ? configured : path.join(this.home, ".gemini");
  }

  private accounts(): AccountEntry[] {
    return Object.entries(this.config.get().providers).flatMap(([provider, value]) => {
      const entry = readEntry(value);
      const profile = entry?.env?.GEMINI_HOME;
      if (entry?.extends !== "antigravity" || !profile || !path.isAbsolute(profile)) return [];
      const command = entry.command?.length ? entry.command : DEFAULT_COMMAND;
      const appData = appDataArgument(command) ?? "antigravity-cli";
      return [
        {
          provider,
          label: entry.label ?? provider,
          command,
          layout: { profile, appData: path.join(profile, appData) },
        },
      ];
    });
  }

  private account(provider: string): AccountEntry {
    const account = this.accounts().find((entry) => entry.provider === provider);
    if (!account) throw new Error("This provider is not an Antigravity account.");
    return account;
  }

  /**
   * The agy the default account runs: its command override (such as a release that
   * `paseo provider install-antigravity` pinned), else `agy` from the daemon's PATH.
   */
  private sharedBinary(): { command: string; env: Record<string, string> } {
    const entry = readEntry(this.config.get().providers.antigravity);
    const command = entry?.command?.[0] ?? DEFAULT_COMMAND[0];
    const autoUpdate = entry?.env?.AGY_CLI_DISABLE_AUTO_UPDATE;
    return { command, env: autoUpdate ? { AGY_CLI_DISABLE_AUTO_UPDATE: autoUpdate } : {} };
  }

  private serialize<T>(profile: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(profile) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(run);
    this.locks.set(profile, next);
    void next
      .finally(() => {
        if (this.locks.get(profile) === next) this.locks.delete(profile);
      })
      .catch(() => undefined);
    return next;
  }

  private syncAccount(account: AccountEntry, sourceHashes?: Map<string, Promise<string>>) {
    return this.serialize(account.layout.profile, () =>
      syncSharedContent({ sourceRoot: this.sourceRoot(), account: account.layout, sourceHashes }),
    );
  }

  /** Syncs one account, or every account when `provider` is omitted. */
  async sync(provider?: string): Promise<void> {
    const accounts = provider ? [this.account(provider)] : this.accounts();
    const sourceHashes = new Map<string, Promise<string>>();
    for (const account of accounts) await this.syncAccount(account, sourceHashes);
  }

  /** Background sync of every account; failures are logged. */
  syncAllInBackground(reason: string): void {
    void this.sync().catch((error) => {
      this.logger.warn({ err: error, reason }, "Antigravity shared content sync failed");
    });
  }

  /**
   * Brings an account's shared content up to date before agy starts in it. A slow or failing copy
   * never blocks the session: it is logged and the session starts with what the account has.
   */
  async prepareLaunch(provider: string): Promise<void> {
    const account = this.accounts().find((entry) => entry.provider === provider);
    if (!account) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.logger.warn({ provider }, "Antigravity shared content sync is slow; starting anyway");
        resolve();
      }, LAUNCH_SYNC_TIMEOUT_MS);
    });
    try {
      await Promise.race([
        (async () => {
          const statuses = await this.syncAccount(account);
          const failed = statuses.filter((item) => item.state === "error");
          if (failed.length)
            this.logger.warn({ provider, failed }, "Antigravity shared content not fully synced");
        })(),
        timeout,
      ]);
    } catch (error) {
      this.logger.warn({ err: error, provider }, "Antigravity shared content sync failed");
    } finally {
      clearTimeout(timer);
    }
  }

  async setExcluded(provider: string, key: string, excluded: boolean): Promise<void> {
    const account = this.account(provider);
    await this.serialize(account.layout.profile, () =>
      setSharedItemExcluded(account.layout.profile, key, excluded),
    );
    await this.syncAccount(account);
  }

  /** Points an account at the default account's agy, keeping its other launch arguments. */
  async useSharedBinary(provider: string): Promise<void> {
    const account = this.account(provider);
    const shared = this.sharedBinary();
    const env = readEntry(this.config.get().providers[provider])?.env ?? {};
    await this.config.patch({
      providers: {
        [provider]: {
          command: [shared.command, ...account.command.slice(1)],
          env: { ...env, ...shared.env },
        },
      },
    } as MutableDaemonConfigPatch);
  }

  async status(): Promise<AntigravityAccountsStatus> {
    const sourceRoot = this.sourceRoot();
    const sourceHashes = new Map<string, Promise<string>>();
    const binaries = new Map<string, Promise<BinaryInfo>>();
    const binary = (command: string) => {
      let info = binaries.get(command);
      if (!info) {
        info = readBinary(command);
        binaries.set(command, info);
      }
      return info;
    };
    const shared = await binary(this.sharedBinary().command);
    const accounts = await Promise.all(
      this.accounts().map(async (account) => {
        const [info, items] = await Promise.all([
          binary(account.command[0]),
          readSharedContentStatus({ sourceRoot, account: account.layout, sourceHashes }).catch(
            (error) => {
              this.logger.warn({ err: error }, "Could not read Antigravity shared content");
              return [];
            },
          ),
        ]);
        return {
          provider: account.provider,
          label: account.label,
          profile: account.layout.profile,
          binary: {
            command: account.command[0],
            path: info.path,
            version: info.version,
            shared: info.path !== null && info.path === shared.path,
          },
          items,
        };
      }),
    );
    return {
      sourceRoot,
      sharedBinary: shared,
      items: await listSharedItems(sourceRoot),
      accounts,
    };
  }
}

interface BinaryInfo {
  path: string | null;
  version: string | null;
}

async function readBinary(command: string): Promise<BinaryInfo> {
  const resolved = path.isAbsolute(command)
    ? await stat(command)
        .then((info) => (info.isFile() ? command : null))
        .catch(() => null)
    : await findExecutable(command, { probe: false });
  if (!resolved) return { path: null, version: null };
  try {
    const { stdout } = await execCommand(resolved, ["--version"], {
      envOverlay: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      timeout: VERSION_TIMEOUT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024,
    });
    // Strip terminal styling some CLI builds print around the version.
    const line = stdout
      .replaceAll(String.fromCharCode(27), "")
      .replace(/\[[0-9;]*m/g, "")
      .trim()
      .split("\n")[0]
      ?.trim();
    return { path: resolved, version: line || null };
  } catch {
    return { path: resolved, version: null };
  }
}
