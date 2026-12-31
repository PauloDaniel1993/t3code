import type { HostDiskSnapshot, HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";

export const percentOf = (fraction: number) => Math.round(Math.max(0, Math.min(1, fraction)) * 100);

const percentUsed = (used: number, total: number) => (total > 0 ? percentOf(used / total) : 0);

const WINDOWS_DRIVE_ROOT = /^([A-Za-z]):\\?$/;

function formatHostDiskName(disk: Pick<HostDiskSnapshot, "mount" | "label">): string {
  const driveMatch = WINDOWS_DRIVE_ROOT.exec(disk.mount);
  if (driveMatch) {
    const drive = `${driveMatch[1]!.toUpperCase()}:`;
    return disk.label ? `${disk.label} (${drive})` : drive;
  }
  return disk.label ?? disk.mount;
}

/** The reported disk that holds `path`, or null when the mount list cannot tell. */
function findDiskForPath(disks: ReadonlyArray<HostDiskEntry>, path: string): HostDiskEntry | null {
  const drive = /^([A-Za-z]):/.exec(path)?.[1]?.toUpperCase();
  let deepest: HostDiskEntry | null = null;
  for (const disk of disks) {
    if (drive !== undefined) {
      if (WINDOWS_DRIVE_ROOT.exec(disk.mount)?.[1]?.toUpperCase() === drive) return disk;
      continue;
    }
    // The server leaves out network mounts, so a path matching only "/" may be on one of those.
    if (disk.mount === "/") continue;
    if (path !== disk.mount && !path.startsWith(`${disk.mount}/`)) continue;
    if (deepest === null || disk.mount.length > deepest.mount.length) deepest = disk;
  }
  return deepest;
}

/** Names a disk only where there are others to confuse it with. */
function shortDiskName(disk: HostDiskEntry | undefined, diskCount: number): string | null {
  if (disk === undefined || diskCount < 2 || disk.mount === "/") return null;
  return disk.mount.replace(/\\$/, "");
}

interface DiskUsage {
  readonly freeBytes: number;
  readonly usedBytes: number;
  readonly totalBytes: number;
  readonly usedPercent: number;
}

interface HostDiskEntry extends DiskUsage {
  readonly mount: string;
  readonly displayName: string;
  readonly isT3Storage: boolean;
}

export interface HostStorageSummary {
  readonly primary: DiskUsage;
  /** Drive letter or mount of `primary`; null when it is the only disk or not known. */
  readonly primaryName: string | null;
  readonly primarySource: "t3" | "disks";
  /** All mounted local disks reported by the server, sorted with T3 storage first. */
  readonly disks: ReadonlyArray<HostDiskEntry>;
  readonly combined: DiskUsage | null;
}

export function summarizeHostStorage(
  snapshot: Pick<HostResourcesSnapshot, "diskFreeBytes" | "diskTotalBytes" | "disks">,
  /** Reports the disk holding this path as `primary` when it is known. */
  preferredPath?: string | null,
): HostStorageSummary | null {
  const disks: Array<HostDiskEntry> = [];
  let wslDriveCount = 0;
  let totalAllBytes = 0;
  let freeAllBytes = 0;
  for (const entry of snapshot.disks ?? []) {
    if (entry.totalBytes <= 0) continue;
    if (entry.isWslDrive) wslDriveCount++;
    const freeBytes = Math.min(entry.totalBytes, Math.max(0, entry.freeBytes));
    const usedBytes = entry.totalBytes - freeBytes;
    totalAllBytes += entry.totalBytes;
    freeAllBytes += freeBytes;
    disks.push({
      mount: entry.mount,
      displayName: formatHostDiskName(entry),
      freeBytes,
      usedBytes,
      totalBytes: entry.totalBytes,
      usedPercent: percentUsed(usedBytes, entry.totalBytes),
      isT3Storage: entry.isT3Storage === true,
    });
  }
  const usedAllBytes = Math.max(0, totalAllBytes - freeAllBytes);
  // A Windows drive can contain the WSL virtual disk. Mount data cannot tell us which one.
  const mixed = wslDriveCount > 0 && wslDriveCount < disks.length;
  const combined = mixed
    ? null
    : {
        freeBytes: freeAllBytes,
        usedBytes: usedAllBytes,
        totalBytes: totalAllBytes,
        usedPercent: percentUsed(usedAllBytes, totalAllBytes),
      };

  const preferred = preferredPath ? findDiskForPath(disks, preferredPath) : null;
  if (preferred !== null) {
    return {
      primary: preferred,
      primaryName: shortDiskName(preferred, disks.length),
      primarySource: "disks",
      disks,
      combined,
    };
  }

  const diskFree = snapshot.diskFreeBytes ?? null;
  const diskTotal = snapshot.diskTotalBytes ?? null;
  if (diskFree !== null && diskTotal !== null && diskTotal > 0) {
    const primaryFree = Math.min(diskTotal, Math.max(0, diskFree));
    const primaryUsed = diskTotal - primaryFree;
    return {
      primary: {
        freeBytes: primaryFree,
        usedBytes: primaryUsed,
        totalBytes: diskTotal,
        usedPercent: percentUsed(primaryUsed, diskTotal),
      },
      primaryName: shortDiskName(
        disks.find((disk) => disk.isT3Storage && disk.totalBytes === diskTotal),
        disks.length,
      ),
      primarySource: "t3",
      disks,
      combined,
    };
  }

  if (disks.length > 0 && totalAllBytes > 0) {
    return {
      primary: combined ?? disks[0]!,
      primaryName: null,
      primarySource: "disks",
      disks,
      combined,
    };
  }

  return null;
}
