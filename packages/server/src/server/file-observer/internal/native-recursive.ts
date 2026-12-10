import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import { type DirectoryWatcher, watchDirectory } from "../../../utils/watch-directory.js";
import { FileObservationLimitError } from "./errors.js";
import type { BackendDiagnostics, ObservationBackend, ObservationHost } from "./contracts.js";
import type { ObserverPaths } from "./paths.js";
import { isMissingPathError, toError } from "./paths.js";
import { createScanSliceBudget, type ScanSliceBudget } from "./scan-slice.js";

const MAX_TRACKED_ENTRIES = 250_000;
// fs.stat runs on the libuv threadpool, which is four threads and shared by the
// whole daemon. One stat per native event pins it and unrelated filesystem work
// stalls. Beyond the queue bound, fall back to a directory scan, which finds the
// same paths at a fraction of the cost.
const MAX_CONCURRENT_CLASSIFICATIONS = 32;
const MAX_QUEUED_CLASSIFICATIONS = 2_048;
const AUDIT_QUIET_MS = 500;
const AUDIT_MAX_DIRTY_MS = 5_000;
const OPTIONAL_AUDIT_QUIET_MS = 8_000;
const OPTIONAL_AUDIT_MAX_DIRTY_MS = 8_000;
const FULL_AUDIT_QUIET_MS = 30_000;
const FULL_AUDIT_MIN_INTERVAL_MS = 30_000;
const FULL_AUDIT_MAX_DIRTY_MS = 5 * 60_000;

interface DirectoryEntry {
  // Store single-segment basenames (`Dirent.name`) rather than full paths so large trees
  // do not retain 100k+ full path strings or `path.join` ConsString/SlicedString trees.
  directories: Set<string> | null;
  files: Set<string> | null;
}

interface SubtreeInventory {
  entries: Map<string, DirectoryEntry>;
  fileCount: number;
}

/**
 * Joins an already-normalized directory path with a single `Dirent.name` segment.
 * Avoids `path.join`, whose POSIX normalizer slices and re-concatenates every path segment
 * into deep unflattened V8 ConsString/SlicedString trees (~7x memory overhead on 100k+ paths).
 */
function joinChildPath(directory: string, name: string): string {
  const last = directory.charCodeAt(directory.length - 1);
  if (last === 47 /* / */ || last === 92 /* \ */) {
    return `${directory}${name}`;
  }
  return `${directory}${sep}${name}`;
}

type WatchDirectory = (
  root: string,
  listener: (eventType: string, filename: string | null) => void,
) => DirectoryWatcher;

const watchRecursively: WatchDirectory = (root, listener) =>
  watchDirectory(root, { recursive: true }, listener);

export function createNativeRecursiveBackend(
  host: ObservationHost,
  paths: ObserverPaths,
  observe: WatchDirectory = watchRecursively,
): ObservationBackend {
  return new NativeRecursiveBackend(host, paths, observe);
}

class NativeRecursiveBackend implements ObservationBackend {
  private watcher: ReturnType<WatchDirectory> | null = null;
  // Total tracked files: sum of `entry.files?.size` across `this.entries` plus `this.orphanFiles.size`.
  private fileCount = 0;
  // Files classified before their parent directory has an entries bucket.
  // walkSubtree can only reach files through that bucket, so these stay
  // tracked directly until a scoped audit builds the bucket and adopts them.
  // Bounded by every file classified within one full-audit window (up to
  // FULL_AUDIT_MAX_DIRTY_MS, 5 minutes) whose parent never got a bucket, not
  // by the size of the tracked set.
  private orphanFiles = new Set<string>();
  // Authoritative directory index: `this.entries.has(dir)` is the tracked directory set.
  private entries = new Map<string, DirectoryEntry>();
  private readonly classifications = new Set<Promise<void>>();
  private readonly classificationQueue: Array<{
    path: string;
    onPresent: (isDirectory: boolean) => void;
  }> = [];
  private readonly localScopes = new Set<string>();
  private readonly changeScopes = new Set<string>();
  private readonly recursiveScopes = new Set<string>();
  private reconcileTail: Promise<void> = Promise.resolve();
  private queueDepth = 0;
  private inFlight = false;
  private auditTimer: NodeJS.Timeout | null = null;
  private fullAuditTimer: NodeJS.Timeout | null = null;
  private fullAuditRequested = false;
  private auditDirty = false;
  private auditDirtySince: number | null = null;
  private auditLastDirtyAt: number | null = null;
  private auditQueued = false;
  private auditRunning = false;
  private safetyAuditPending = false;
  private safetyAuditDirtySince: number | null = null;
  private safetyAuditLastDirtyAt: number | null = null;
  private lastFullAuditAt = Number.NEGATIVE_INFINITY;
  private generation = 0;
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly host: ObservationHost,
    private readonly paths: ObserverPaths,
    private readonly observe: WatchDirectory,
  ) {}

  async start(): Promise<void> {
    this.watchRoot();
    this.fullAuditRequested = true;
    this.auditQueued = true;
    await this.enqueueAudit(false, this.generation);
  }

  async updateIgnore(): Promise<void> {
    this.discardIgnoredClassifications();
    const inFlight = [...this.classifications];
    this.generation += 1;
    this.cancelAudits();
    this.fullAuditRequested = true;
    this.auditQueued = true;
    await this.enqueueAudit(true, this.generation);
    await Promise.allSettled(inFlight);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.cancelAudits();
    this.watcher?.close();
    this.watcher = null;
    this.closePromise = this.finishClose();
    return this.closePromise;
  }

  getDiagnostics(): BackendDiagnostics {
    return {
      nativeHandleCount: this.watcher ? 1 : 0,
      nativeTrackedFileCount: this.fileCount,
      pendingReconciliationWorkCount:
        this.localScopes.size +
        this.changeScopes.size +
        this.recursiveScopes.size +
        this.classifications.size +
        this.classificationQueue.length +
        this.queueDepth +
        Number(this.auditTimer !== null || this.auditQueued || this.auditDirty),
      pendingClassificationCount: this.classifications.size + this.classificationQueue.length,
      reconciliationInFlight: this.inFlight,
    };
  }

  private async finishClose(): Promise<void> {
    await this.reconcileTail;
    this.classificationQueue.length = 0;
    await Promise.allSettled(this.classifications);
    this.watcher?.close();
    this.watcher = null;
    this.fileCount = 0;
    this.orphanFiles.clear();
    this.entries.clear();
  }

  private hasTrackedFile(path: string): boolean {
    if (this.orphanFiles.has(path)) return true;
    return this.entries.get(dirname(path))?.files?.has(basename(path)) ?? false;
  }

  private watchRoot(): void {
    const watcher = this.observe(this.host.root, (eventType, filename) => {
      if (!this.host.isActive()) return;
      this.host.metrics.nativeEventCount += 1;
      if (!filename) {
        this.host.metrics.nativePathlessEventCount += 1;
        this.host.queueEvent("update", this.host.root);
        this.requestAudit(this.host.root);
        return;
      }
      const path = resolve(this.host.root, filename.toString());
      if (this.host.isIgnored(path)) return;
      const scope = path === this.host.root ? this.host.root : dirname(path);
      const knownDirectory = this.entries.has(path);
      this.requestChangeAudit(scope);
      if (eventType === "change") {
        this.host.metrics.nativeChangeEventCount += 1;
        this.host.queueEvent("update", path);
        if (knownDirectory) this.requestAudit(path, true);
        if (knownDirectory || this.hasTrackedFile(path)) return;
        // A coalesced creation can arrive only as a change. Classify unknown
        // paths so later deletion scans can find them in the inventory.
      } else {
        this.host.metrics.nativeRenameEventCount += 1;
        if (knownDirectory) this.requestAudit(scope);
      }
      this.classify(path, (isDirectory) => {
        if (!isDirectory) {
          const entry = this.entries.get(scope);
          if (entry) {
            // Remember files as soon as we announce them. A coalesced delete must
            // still be found by the next audit, even before the first directory scan.
            const name = basename(path);
            const files = (entry.files ??= new Set());
            const wasOrphan = this.orphanFiles.delete(path);
            if (!files.has(name)) {
              files.add(name);
              if (!wasOrphan) this.fileCount += 1;
            } else if (wasOrphan) {
              this.fileCount -= 1;
            }
          } else {
            // No inventory for the parent yet. startClassification already
            // announced this as a create, so it must stay findable for a
            // matching delete: track it directly until a scoped audit builds
            // the bucket and adopts it (see orphanFiles above).
            if (!this.orphanFiles.has(path)) {
              this.orphanFiles.add(path);
              this.fileCount += 1;
            }
            this.requestAudit(scope);
          }
          return;
        }
        if (knownDirectory) this.requestAudit(path, true);
        else this.requestAudit(scope);
      });
    });
    watcher.on("error", (error) => {
      if (this.host.isActive()) this.host.fail(toError(error));
    });
    this.watcher = watcher;
  }

  private enqueueAudit(emitDiff: boolean, generation: number): Promise<void> {
    this.queueDepth += 1;
    const result = this.reconcileTail
      .then(() => this.runAudit(emitDiff, generation))
      .finally(() => {
        this.queueDepth -= 1;
      });
    this.reconcileTail = result.catch(() => undefined);
    return result;
  }

  private async runAudit(emitDiff: boolean, generation: number): Promise<void> {
    this.auditQueued = false;
    if (!this.canCommit(generation)) return;
    const fullAudit = this.fullAuditRequested;
    const localScopes = [...this.localScopes];
    const changeScopes = [...this.changeScopes];
    const recursiveScopes = [...this.recursiveScopes];
    this.fullAuditRequested = false;
    this.localScopes.clear();
    this.changeScopes.clear();
    this.recursiveScopes.clear();
    if (fullAudit) this.clearSafetyAudit();
    this.auditRunning = true;
    this.auditDirty = false;
    this.auditDirtySince = null;
    this.auditLastDirtyAt = null;
    this.inFlight = true;
    const startedAt = performance.now();
    try {
      if (fullAudit) {
        await this.reconcileFullTree(emitDiff, generation);
        if (!this.canCommit(generation)) return;
        this.lastFullAuditAt = performance.now();
        this.host.metrics.fullReconciliationCount += 1;
      } else {
        await this.reconcileScopes(localScopes, changeScopes, recursiveScopes, generation);
        this.host.metrics.scopedReconciliationCount += 1;
      }
    } catch (error) {
      this.host.metrics.reconciliationFailureCount += 1;
      throw error;
    } finally {
      const durationMs = performance.now() - startedAt;
      this.host.metrics.reconciliationCount += 1;
      this.host.metrics.lastReconciliationDurationMs = durationMs;
      this.host.metrics.maxReconciliationDurationMs = Math.max(
        this.host.metrics.maxReconciliationDurationMs,
        durationMs,
      );
      this.inFlight = false;
      this.auditRunning = false;
      if (this.safetyAuditPending && this.host.isActive()) this.scheduleFullAudit();
      if (this.auditDirty && this.host.isActive()) this.scheduleAudit();
    }
  }

  /**
   * Reconciles the whole watched root in-place rather than constructing a second full
   * copy of the inventory. Eliminates the 2x heap/RSS spike during safety and ignore audits.
   */
  private async reconcileFullTree(emitDiff: boolean, generation: number): Promise<void> {
    const visited = new Set<string>();
    const pending = [this.host.root];
    const slice = createScanSliceBudget();
    let visitedFiles = 0;

    while (pending.length > 0 && this.canCommit(generation)) {
      const directory = pending.pop();
      if (!directory || this.host.isIgnored(directory)) continue;
      const children = await this.readChildrenForTreeScan(directory);
      if (!children || !this.canCommit(generation) || this.host.isIgnored(directory)) continue;

      const baseCount = visitedFiles + visited.size + 1;
      const next = await this.buildDirectoryEntry(
        directory,
        children,
        baseCount,
        generation,
        slice,
      );
      if (!next) continue;

      visitedFiles += this.commitFullAuditDirectory(directory, next, emitDiff);
      visited.add(directory);
      this.enqueueChildDirectories(directory, next.directories, pending);
      if (slice.isExpired()) await slice.yield();
    }

    if (!this.canCommit(generation)) return;
    this.pruneUnvisitedEntries(visited, emitDiff);
  }

  private commitFullAuditDirectory(
    directory: string,
    next: DirectoryEntry,
    emitDiff: boolean,
  ): number {
    const previous = this.entries.get(directory);
    const adoptedOrphans = this.adoptDirectoryFiles(
      directory,
      previous?.files ?? null,
      next.files,
      emitDiff,
    );
    if (emitDiff) {
      this.emitDeletedDirectoryFiles(directory, previous?.files ?? null, next.files);
    }
    const nextFileCount = next.files?.size ?? 0;
    const prevFileCount = previous?.files?.size ?? 0;
    this.fileCount += nextFileCount - prevFileCount - adoptedOrphans;
    this.entries.set(directory, next);
    return nextFileCount;
  }

  private async readChildrenForTreeScan(directory: string): Promise<Dirent[] | null> {
    try {
      return await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error) && !this.host.isActive()) return null;
      if (!isMissingPathError(error) || directory === this.host.root) throw error;
      return null;
    }
  }

  private async buildDirectoryEntry(
    directory: string,
    children: Dirent[],
    baseCount: number,
    generation: number,
    slice: ScanSliceBudget,
  ): Promise<DirectoryEntry | null> {
    this.assertWithinLimit(baseCount);
    let directories: Set<string> | null = null;
    let files: Set<string> | null = null;
    for (const child of children) {
      if (slice.shouldYield()) {
        await slice.yield();
        if (!this.canCommit(generation) || this.host.isIgnored(directory)) return null;
      }
      const childPath = joinChildPath(directory, child.name);
      if (this.host.isIgnoredRoot(childPath)) continue;
      if (child.isDirectory()) {
        (directories ??= new Set()).add(child.name);
      } else {
        const fileSet = (files ??= new Set());
        fileSet.add(child.name);
        this.assertWithinLimit(baseCount + fileSet.size);
      }
    }
    return { directories, files };
  }

  private adoptDirectoryFiles(
    directory: string,
    previousFiles: Set<string> | null,
    nextFiles: Set<string> | null,
    emitCreates: boolean,
  ): number {
    if (!nextFiles) return 0;
    let adoptedOrphans = 0;
    const hasOrphans = this.orphanFiles.size > 0;
    for (const name of nextFiles) {
      const wasTracked = previousFiles?.has(name) ?? false;
      if (hasOrphans) {
        const fullPath = joinChildPath(directory, name);
        if (this.orphanFiles.delete(fullPath)) {
          adoptedOrphans += 1;
          continue;
        }
        if (emitCreates && !wasTracked) this.host.queueEvent("create", fullPath);
        continue;
      }
      if (emitCreates && !wasTracked) {
        this.host.queueEvent("create", joinChildPath(directory, name));
      }
    }
    return adoptedOrphans;
  }

  private emitDeletedDirectoryFiles(
    directory: string,
    previousFiles: Set<string> | null,
    nextFiles: Set<string> | null,
  ): number {
    if (!previousFiles) return 0;
    let deleted = 0;
    for (const name of previousFiles) {
      if (nextFiles?.has(name)) continue;
      deleted += 1;
      this.host.queueEvent("delete", joinChildPath(directory, name));
    }
    return deleted;
  }

  private enqueueChildDirectories(
    directory: string,
    directories: Set<string> | null,
    pending: string[],
  ): void {
    if (!directories) return;
    for (const childDir of directories) {
      pending.push(joinChildPath(directory, childDir));
    }
  }

  private pruneUnvisitedEntries(visited: Set<string>, emitDiff: boolean): void {
    for (const [directory, entry] of this.entries) {
      if (visited.has(directory)) continue;
      if (entry.files) {
        this.fileCount -= entry.files.size;
        if (emitDiff) this.emitDeletedDirectoryFiles(directory, entry.files, null);
      }
      this.entries.delete(directory);
      if (emitDiff && !this.hasTrackedFile(directory)) {
        this.host.queueEvent("delete", directory);
      }
    }
    for (const path of this.orphanFiles) {
      this.orphanFiles.delete(path);
      this.fileCount -= 1;
      if (emitDiff && !this.hasTrackedFile(path)) {
        this.host.queueEvent("delete", path);
      }
    }
  }

  private async scanTree(root: string, generation: number): Promise<SubtreeInventory> {
    const entries = new Map<string, DirectoryEntry>();
    const pending = [root];
    const slice = createScanSliceBudget();
    const inventory: SubtreeInventory = { entries, fileCount: 0 };
    while (pending.length > 0 && this.canCommit(generation)) {
      const directory = pending.pop();
      if (!directory || this.host.isIgnored(directory)) continue;
      const children = await this.readChildrenForTreeScan(directory);
      if (!children) {
        if (!this.host.isActive()) return inventory;
        continue;
      }
      if (!this.canCommit(generation)) return inventory;
      if (this.host.isIgnored(directory)) continue;
      const baseCount = inventory.fileCount + inventory.entries.size + 1;
      const entry = await this.buildDirectoryEntry(
        directory,
        children,
        baseCount,
        generation,
        slice,
      );
      if (!entry) {
        if (!this.canCommit(generation)) return inventory;
        continue;
      }
      inventory.fileCount += entry.files?.size ?? 0;
      this.enqueueChildDirectories(directory, entry.directories, pending);
      inventory.entries.set(directory, entry);
      if (slice.isExpired()) await slice.yield();
    }
    return inventory;
  }

  private async reconcileScopes(
    localScopes: string[],
    changeScopes: string[],
    recursiveScopes: string[],
    generation: number,
  ): Promise<void> {
    const forcedLocalScopes = new Set(localScopes);
    const forcedRecursiveScopes = this.paths.collapse(recursiveScopes);
    for (const directory of new Set(localScopes)) {
      await this.reconcileDirectory(directory, generation);
      if (!this.canCommit(generation)) return;
      await new Promise<void>((done) => setImmediate(done));
    }
    for (const directory of new Set(recursiveScopes)) {
      await this.reconcileSubtree(directory, generation);
      if (!this.canCommit(generation)) return;
      await new Promise<void>((done) => setImmediate(done));
    }
    // Parent scans are shallow, so a queued parent cannot cover its children.
    for (const directory of new Set(changeScopes)) {
      const alreadyCovered =
        forcedLocalScopes.has(directory) ||
        forcedRecursiveScopes.some((scope) => this.host.isPathInside(scope, directory));
      if (alreadyCovered) continue;
      await this.reconcileDirectory(directory, generation);
      if (!this.canCommit(generation)) return;
      await new Promise<void>((done) => setImmediate(done));
    }
  }

  private async reconcileDirectory(directory: string, generation: number): Promise<void> {
    if (this.host.isIgnored(directory)) {
      this.removeSubtree(directory, false);
      return;
    }
    if (directory !== this.host.root && !this.entries.has(directory)) {
      await this.reconcileUnknownSubtree(directory, generation);
      return;
    }
    const next = await this.readDirectory(directory, generation);
    if (!this.canCommit(generation)) return;
    if (!next) {
      this.removeSubtree(directory, !this.host.isIgnored(directory));
      return;
    }
    const previous = this.entries.get(directory);
    this.fileCount -= this.emitDeletedDirectoryFiles(
      directory,
      previous?.files ?? null,
      next.files,
    );
    this.removeDeletedChildDirectories(directory, previous?.directories ?? null, next.directories);
    const adoptedOrphans = this.adoptDirectoryFiles(
      directory,
      previous?.files ?? null,
      next.files,
      true,
    );
    const addedFiles = this.countAddedDirectoryFiles(previous?.files ?? null, next.files);
    this.fileCount += addedFiles - adoptedOrphans;
    const completed = await this.reconcileAddedChildDirectories(
      directory,
      previous?.directories ?? null,
      next,
      generation,
    );
    if (!completed) return;
    this.entries.set(directory, next);
    this.assertWithinLimit(this.fileCount + this.entries.size);
  }

  private countAddedDirectoryFiles(
    previousFiles: Set<string> | null,
    nextFiles: Set<string> | null,
  ): number {
    if (!nextFiles) return 0;
    let added = 0;
    for (const name of nextFiles) {
      if (!previousFiles?.has(name)) added += 1;
    }
    return added;
  }

  private removeDeletedChildDirectories(
    directory: string,
    previousDirectories: Set<string> | null,
    nextDirectories: Set<string> | null,
  ): void {
    if (!previousDirectories) return;
    for (const name of previousDirectories) {
      if (!nextDirectories?.has(name)) {
        this.removeSubtree(joinChildPath(directory, name), true);
      }
    }
  }

  private async reconcileAddedChildDirectories(
    directory: string,
    previousDirectories: Set<string> | null,
    next: DirectoryEntry,
    generation: number,
  ): Promise<boolean> {
    if (!next.directories) return true;
    for (const name of next.directories) {
      if (previousDirectories?.has(name)) continue;
      const childPath = joinChildPath(directory, name);
      const inventory = await this.scanTree(childPath, generation);
      if (!this.canCommit(generation)) return false;
      if (!inventory.entries.has(childPath)) {
        next.directories.delete(name);
        continue;
      }
      this.mergeInventory(inventory, true);
    }
    if (next.directories.size === 0) next.directories = null;
    return true;
  }

  private async reconcileUnknownSubtree(directory: string, generation: number): Promise<void> {
    const inventory = await this.scanTree(directory, generation);
    if (!this.canCommit(generation)) return;
    if (!inventory.entries.has(directory)) {
      this.removeSubtree(directory, true);
      return;
    }
    const parent = this.entries.get(dirname(directory));
    if (parent) {
      (parent.directories ??= new Set()).add(basename(directory));
    }
    this.mergeInventory(inventory, true);
  }

  private async readDirectory(
    directory: string,
    generation: number,
  ): Promise<DirectoryEntry | null> {
    this.host.metrics.nativeShallowScanCount += 1;
    let children: Dirent[];
    try {
      children = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (!isMissingPathError(error) || directory === this.host.root) throw error;
      return null;
    }
    if (!this.canCommit(generation) || this.host.isIgnored(directory)) return null;
    let directories: Set<string> | null = null;
    let files: Set<string> | null = null;
    const slice = createScanSliceBudget();
    for (const child of children) {
      if (slice.shouldYield()) {
        await slice.yield();
        if (!this.canCommit(generation) || this.host.isIgnored(directory)) return null;
      }
      const path = joinChildPath(directory, child.name);
      if (this.host.isIgnoredRoot(path)) continue;
      if (child.isDirectory()) (directories ??= new Set()).add(child.name);
      else (files ??= new Set()).add(child.name);
    }
    return { directories, files };
  }

  private async reconcileSubtree(directory: string, generation: number): Promise<void> {
    if (!this.entries.has(directory) || this.host.isIgnored(directory)) return;
    const inventory = await this.scanTree(directory, generation);
    if (!this.canCommit(generation)) return;
    this.emitSubtreeDiff(directory, inventory);
    this.removeSubtree(directory, false);
    // removeSubtree unlinks `directory` from its own parent's directories set
    // as part of tearing down the old subtree. Mirror reconcileUnknownSubtree
    // and re-link it, guarded on the directory still existing -- it can
    // vanish between the `this.entries.has` check above and this scan --
    // or walkSubtree can no longer reach anything under it from the root.
    if (inventory.entries.has(directory)) {
      const parent = this.entries.get(dirname(directory));
      if (parent) {
        (parent.directories ??= new Set()).add(basename(directory));
      }
    }
    this.mergeInventory(inventory, false);
  }

  private emitSubtreeDiff(directory: string, inventory: SubtreeInventory): void {
    const previousDirs = [...this.walkSubtree(directory)];
    for (const [dir, entry] of inventory.entries) {
      if (!entry.files) continue;
      const previous = this.entries.get(dir);
      for (const name of entry.files) {
        if (previous?.files?.has(name)) continue;
        const fullPath = joinChildPath(dir, name);
        if (!this.orphanFiles.has(fullPath)) {
          this.host.queueEvent("create", fullPath);
        }
      }
    }
    for (const dir of previousDirs) {
      const previous = this.entries.get(dir);
      const next = inventory.entries.get(dir);
      this.emitDeletedDirectoryFiles(dir, previous?.files ?? null, next?.files ?? null);
      if (!next) {
        this.host.queueEvent("delete", dir);
      }
    }
  }

  private mergeInventory(inventory: SubtreeInventory, emitCreates: boolean): void {
    for (const [directory, entry] of inventory.entries) {
      const previous = this.entries.get(directory);
      const adoptedOrphans = this.adoptDirectoryFiles(
        directory,
        previous?.files ?? null,
        entry.files,
        emitCreates,
      );
      this.fileCount += (entry.files?.size ?? 0) - (previous?.files?.size ?? 0) - adoptedOrphans;
      this.entries.set(directory, entry);
    }
    this.assertWithinLimit(this.fileCount + this.entries.size);
  }

  // Depends on the invariant that every tracked directory has an `entries` bucket.
  // A root with no bucket yields nothing here, which makes `removeSubtree` a near
  // no-op for that root — it deletes nothing from `entries` and only cleans up
  // matching `orphanFiles` — so nothing enforces the invariant beyond this comment.
  private *walkSubtree(root: string): Generator<string> {
    const stack = [root];
    while (stack.length > 0) {
      const directory = stack.pop();
      if (directory === undefined) continue;
      const entry = this.entries.get(directory);
      if (!entry) continue;
      yield directory;
      if (entry.directories) {
        for (const childName of entry.directories) {
          stack.push(joinChildPath(directory, childName));
        }
      }
    }
  }

  private removeSubtree(root: string, emitDeletes: boolean): void {
    for (const directory of this.walkSubtree(root)) {
      const entry = this.entries.get(directory);
      if (entry) {
        if (entry.files) {
          this.fileCount -= entry.files.size;
          if (emitDeletes) this.emitDeletedDirectoryFiles(directory, entry.files, null);
        }
        // A native rename can name only a deleted file. The scoped scan still
        // knows its parent disappeared, so report that topology change too.
        if (emitDeletes) this.host.queueEvent("delete", directory);
      }
      this.entries.delete(directory);
    }
    // Orphaned files have no directory-index home, so walkSubtree cannot
    // find them. This set is bounded by every file classified within one
    // full-audit window (up to FULL_AUDIT_MAX_DIRTY_MS, 5 minutes) whose
    // parent never got a bucket, not by the tracked-set size.
    for (const path of this.orphanFiles) {
      if (!this.host.isPathInside(root, path)) continue;
      this.orphanFiles.delete(path);
      this.fileCount -= 1;
      if (emitDeletes) this.host.queueEvent("delete", path);
    }
    // `root` can be a tracked file rather than a directory.
    if (this.orphanFiles.delete(root)) {
      this.fileCount -= 1;
      if (emitDeletes) this.host.queueEvent("delete", root);
    }
    const parent = this.entries.get(dirname(root));
    if (parent) {
      const name = basename(root);
      parent.directories?.delete(name);
      if (parent.files?.delete(name)) {
        this.fileCount -= 1;
        if (emitDeletes) this.host.queueEvent("delete", root);
      }
    }
  }

  private requestAudit(scope: string, recursive = false): void {
    if (!this.host.isActive()) return;
    if (recursive) this.recursiveScopes.add(scope);
    else this.localScopes.add(scope);
    this.markAuditDirty();
  }

  private requestChangeAudit(scope: string): void {
    if (!this.host.isActive()) return;
    this.changeScopes.add(scope);
    this.markAuditDirty();
  }

  private markAuditDirty(): void {
    this.requestSafetyAudit();
    const now = performance.now();
    this.auditDirty = true;
    this.auditDirtySince ??= now;
    this.auditLastDirtyAt = now;
    if (this.auditQueued || this.auditRunning) return;
    if (this.auditTimer) clearTimeout(this.auditTimer);
    this.auditTimer = null;
    this.scheduleAudit();
  }

  private scheduleAudit(): void {
    if (
      !this.host.isActive() ||
      !this.auditDirty ||
      this.auditQueued ||
      this.auditRunning ||
      this.auditTimer
    ) {
      return;
    }
    const now = performance.now();
    const optionalOnly = this.isOptionalOnly();
    const quietMs = optionalOnly ? OPTIONAL_AUDIT_QUIET_MS : AUDIT_QUIET_MS;
    const maxDirtyMs = optionalOnly ? OPTIONAL_AUDIT_MAX_DIRTY_MS : AUDIT_MAX_DIRTY_MS;
    const deadline = Math.min(
      (this.auditLastDirtyAt ?? now) + quietMs,
      (this.auditDirtySince ?? now) + maxDirtyMs,
    );
    this.auditTimer = setTimeout(() => this.runScheduledAudit(), Math.max(0, deadline - now));
    this.auditTimer.unref();
  }

  private runScheduledAudit(): void {
    this.auditTimer = null;
    if (!this.host.isActive()) return;
    const now = performance.now();
    const optionalOnly = this.isOptionalOnly();
    const quietMs = optionalOnly ? OPTIONAL_AUDIT_QUIET_MS : AUDIT_QUIET_MS;
    const maxDirtyMs = optionalOnly ? OPTIONAL_AUDIT_MAX_DIRTY_MS : AUDIT_MAX_DIRTY_MS;
    const deadline = Math.min(
      (this.auditLastDirtyAt ?? now) + quietMs,
      (this.auditDirtySince ?? now) + maxDirtyMs,
    );
    if (now < deadline) {
      this.scheduleAudit();
      return;
    }
    this.auditQueued = true;
    void this.enqueueAudit(true, this.generation).catch((error: unknown) =>
      this.host.fail(toError(error)),
    );
  }

  private isOptionalOnly(): boolean {
    return (
      !this.fullAuditRequested &&
      this.localScopes.size === 0 &&
      this.recursiveScopes.size === 0 &&
      this.changeScopes.size > 0
    );
  }

  private requestSafetyAudit(): void {
    const now = performance.now();
    this.safetyAuditPending = true;
    this.safetyAuditDirtySince ??= now;
    this.safetyAuditLastDirtyAt = now;
    this.scheduleFullAudit();
  }

  private scheduleFullAudit(): void {
    if (
      !this.host.isActive() ||
      !this.safetyAuditPending ||
      this.auditRunning ||
      this.fullAuditTimer
    ) {
      return;
    }
    const now = performance.now();
    const deadline = this.fullAuditDeadline(now);
    this.fullAuditTimer = setTimeout(
      () => this.runScheduledFullAudit(),
      Math.max(0, deadline - now),
    );
    this.fullAuditTimer.unref();
  }

  private runScheduledFullAudit(): void {
    this.fullAuditTimer = null;
    if (!this.host.isActive() || !this.safetyAuditPending || this.auditRunning) return;
    const now = performance.now();
    if (now < this.fullAuditDeadline(now)) {
      this.scheduleFullAudit();
      return;
    }
    this.safetyAuditPending = false;
    this.fullAuditRequested = true;
    this.auditDirty = true;
    this.auditDirtySince ??= now;
    this.scheduleAudit();
  }

  private fullAuditDeadline(now: number): number {
    const quietDeadline = (this.safetyAuditLastDirtyAt ?? now) + FULL_AUDIT_QUIET_MS;
    const intervalDeadline = this.lastFullAuditAt + FULL_AUDIT_MIN_INTERVAL_MS;
    const starvationDeadline = (this.safetyAuditDirtySince ?? now) + FULL_AUDIT_MAX_DIRTY_MS;
    return Math.min(starvationDeadline, Math.max(intervalDeadline, quietDeadline));
  }

  private clearSafetyAudit(): void {
    this.safetyAuditPending = false;
    this.safetyAuditDirtySince = null;
    this.safetyAuditLastDirtyAt = null;
    if (this.fullAuditTimer) clearTimeout(this.fullAuditTimer);
    this.fullAuditTimer = null;
  }

  private cancelAudits(): void {
    if (this.auditTimer) clearTimeout(this.auditTimer);
    if (this.fullAuditTimer) clearTimeout(this.fullAuditTimer);
    this.auditTimer = null;
    this.fullAuditTimer = null;
    this.localScopes.clear();
    this.changeScopes.clear();
    this.recursiveScopes.clear();
    this.fullAuditRequested = false;
    this.auditDirty = false;
    this.auditDirtySince = null;
    this.auditLastDirtyAt = null;
    this.safetyAuditPending = false;
    this.safetyAuditDirtySince = null;
    this.safetyAuditLastDirtyAt = null;
  }

  private classify(path: string, onPresent: (isDirectory: boolean) => void): void {
    if (this.classificationQueue.length >= MAX_QUEUED_CLASSIFICATIONS) {
      // Shed load onto the scoped audit, which reads the directory once instead
      // of stat-ing every entry in it.
      this.requestAudit(dirname(path));
      return;
    }
    this.classificationQueue.push({ path, onPresent });
    this.pumpClassifications();
  }

  private discardIgnoredClassifications(): void {
    let kept = 0;
    for (const classification of this.classificationQueue) {
      if (!this.host.isIgnored(classification.path)) {
        this.classificationQueue[kept++] = classification;
      }
    }
    this.classificationQueue.length = kept;
  }

  private pumpClassifications(): void {
    while (
      this.classifications.size < MAX_CONCURRENT_CLASSIFICATIONS &&
      this.classificationQueue.length > 0
    ) {
      const next = this.classificationQueue.shift();
      if (!next) return;
      this.startClassification(next.path, next.onPresent);
    }
  }

  private startClassification(path: string, onPresent: (isDirectory: boolean) => void): void {
    this.host.metrics.nativeClassificationCount += 1;
    let classification!: Promise<void>;
    classification = stat(path)
      .then((stats) => {
        this.host.queueEvent("create", path);
        if (this.host.isActive() && !this.host.isIgnored(path)) onPresent(stats.isDirectory());
        return undefined;
      })
      .catch((error: unknown) => {
        if (isMissingPathError(error)) {
          this.host.queueEvent("delete", path);
          return;
        }
        this.host.fail(toError(error));
      })
      .finally(() => {
        this.classifications.delete(classification);
        if (this.host.isActive()) this.pumpClassifications();
      });
    this.classifications.add(classification);
  }

  private assertWithinLimit(entryCount: number): void {
    if (entryCount <= MAX_TRACKED_ENTRIES) return;
    throw new FileObservationLimitError(this.host.root, MAX_TRACKED_ENTRIES);
  }

  private canCommit(generation: number): boolean {
    return this.host.isActive() && generation === this.generation;
  }
}
