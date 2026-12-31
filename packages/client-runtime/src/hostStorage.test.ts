import { describe, expect, it } from "vite-plus/test";
import { summarizeHostStorage } from "./hostStorage.ts";

const GiB = 1024 ** 3;

describe("summarizeHostStorage", () => {
  it("does not add a WSL distro disk to the Windows drives that may hold it", () => {
    const storage = summarizeHostStorage({
      disks: [
        { mount: "/", freeBytes: 900 * GiB, totalBytes: 1000 * GiB },
        { mount: "/mnt/c", freeBytes: 200 * GiB, totalBytes: 500 * GiB, isWslDrive: true },
      ],
    });

    expect(storage?.combined).toBeNull();
    expect(storage?.disks).toHaveLength(2);
    expect(storage?.primary).toMatchObject({ freeBytes: 900 * GiB, totalBytes: 1000 * GiB });
  });

  it("still sums disks when none is a WSL drive", () => {
    const storage = summarizeHostStorage({
      disks: [
        { mount: "/", freeBytes: 20 * GiB, totalBytes: 100 * GiB },
        { mount: "/work", freeBytes: 30 * GiB, totalBytes: 100 * GiB },
      ],
    });

    expect(storage?.combined).toEqual({
      freeBytes: 50 * GiB,
      usedBytes: 150 * GiB,
      totalBytes: 200 * GiB,
      usedPercent: 75,
    });
    expect(storage?.primary).toEqual(storage?.combined);
  });

  const windows = {
    diskFreeBytes: 10 * GiB,
    diskTotalBytes: 100 * GiB,
    disks: [
      { mount: "C:\\", freeBytes: 10 * GiB, totalBytes: 100 * GiB, isT3Storage: true },
      { mount: "I:\\", label: "Work", freeBytes: 150 * GiB, totalBytes: 200 * GiB },
    ],
  };
  const linux = {
    diskFreeBytes: 10 * GiB,
    diskTotalBytes: 100 * GiB,
    disks: [
      { mount: "/", freeBytes: 10 * GiB, totalBytes: 100 * GiB, isT3Storage: true },
      { mount: "/work", freeBytes: 150 * GiB, totalBytes: 200 * GiB },
      { mount: "/work/big", freeBytes: 300 * GiB, totalBytes: 400 * GiB },
    ],
  };

  it.each([
    { snapshot: windows, path: "i:\\projects\\app", name: "I:", total: 200 },
    { snapshot: windows, path: "Z:\\app", name: "C:", total: 100 },
    { snapshot: windows, path: null, name: "C:", total: 100 },
    { snapshot: linux, path: "/work/big/app", name: "/work/big", total: 400 },
    { snapshot: linux, path: "/workshop/app", name: null, total: 100 },
  ])("reports the disk holding $path as $name", ({ snapshot, path, name, total }) => {
    const storage = summarizeHostStorage(snapshot, path);

    expect(storage?.primaryName).toBe(name);
    expect(storage?.primary.totalBytes).toBe(total * GiB);
    expect(storage?.disks).toHaveLength(snapshot.disks.length);
  });
});
