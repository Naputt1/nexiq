import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";

vi.mock("node:os", () => ({
  default: {
    totalmem: vi.fn(),
    cpus: vi.fn(),
  },
}));

import {
  computeWorkerHeapMB,
  planWorkers,
  readMemoryBudget,
  readWorkerHeapMB,
} from "./memory.ts";

const GB = 1024 * 1024 * 1024;
const ENV_KEYS = [
  "NEXIQ_TOTAL_WORKERS",
  "NEXIQ_ANALYSIS_HEAP_MB",
  "NEXIQ_WORKER_HEAP_MB",
  "NEXIQ_GC_INTERVAL",
];

const mockedOs = os as unknown as {
  totalmem: ReturnType<typeof vi.fn>;
  cpus: ReturnType<typeof vi.fn>;
};

function machine(totalGB: number, cpuCount: number) {
  mockedOs.totalmem.mockReturnValue(totalGB * GB);
  mockedOs.cpus.mockReturnValue(
    Array.from({ length: cpuCount }, () => ({})),
  );
}

describe("readMemoryBudget", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("scales defaults for an 8 GB / 8 CPU machine", () => {
    machine(8, 8);

    expect(readMemoryBudget()).toEqual({
      totalMB: 8192,
      totalWorkers: 4,
      parentHeapMB: 512,
      workerHeapMB: 256,
      gcInterval: 128,
    });
  });

  it("scales defaults for a 16 GB machine", () => {
    machine(16, 8);

    const budget = readMemoryBudget();

    expect(budget.parentHeapMB).toBe(1024);
    expect(budget.workerHeapMB).toBe(256);
  });

  it("caps defaults for a 32 GB machine", () => {
    machine(32, 16);

    const budget = readMemoryBudget();

    expect(budget.totalWorkers).toBe(4);
    expect(budget.parentHeapMB).toBe(1536);
    expect(budget.workerHeapMB).toBe(384);
  });

  it("holds clamp floors on 4 GB and 2 GB machines", () => {
    machine(4, 4);
    const small = readMemoryBudget();
    expect(small.parentHeapMB).toBe(512);
    expect(small.workerHeapMB).toBe(256);

    machine(2, 2);
    const tiny = readMemoryBudget();
    expect(tiny.totalWorkers).toBe(2);
    expect(tiny.parentHeapMB).toBe(512);
    expect(tiny.workerHeapMB).toBe(256);
  });

  it("lets environment overrides win over defaults", () => {
    machine(8, 8);
    vi.stubEnv("NEXIQ_TOTAL_WORKERS", "2");
    vi.stubEnv("NEXIQ_ANALYSIS_HEAP_MB", "700");
    vi.stubEnv("NEXIQ_WORKER_HEAP_MB", "200");
    vi.stubEnv("NEXIQ_GC_INTERVAL", "0");

    expect(readMemoryBudget()).toEqual({
      totalMB: 8192,
      totalWorkers: 2,
      parentHeapMB: 700,
      workerHeapMB: 200,
      gcInterval: 0,
    });
  });
});

describe("worker heap budget", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
    machine(8, 8);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("splits the parent budget across the pool", () => {
    // The issue #157 repro: 2048 MB parent budget, 4 threads → 512 MB each,
    // instead of the old 192 MB floor that OOMed on a 4.9k-file package.
    expect(computeWorkerHeapMB(2048, 4)).toBe(512);
    expect(computeWorkerHeapMB(1024, 4)).toBe(256);
    // Floor: tiny budgets still give each isolate a usable old space.
    expect(computeWorkerHeapMB(512, 4)).toBe(256);
    // Ceiling: one thread never reserves more than 2048 MB.
    expect(computeWorkerHeapMB(8192, 1)).toBe(2048);
    // Guard the divisor itself.
    expect(computeWorkerHeapMB(1024, 0)).toBe(1024);
  });

  it("lets an explicit heap override win", () => {
    expect(computeWorkerHeapMB(2048, 4, 300)).toBe(300);
    expect(computeWorkerHeapMB(512, 4, 2048)).toBe(2048);
  });

  it("reads the env override per call and scales the default by pool size", () => {
    expect(readWorkerHeapMB(4)).toBe(256);

    vi.stubEnv("NEXIQ_ANALYSIS_HEAP_MB", "2048");
    expect(readWorkerHeapMB(4)).toBe(512);
    expect(readWorkerHeapMB(2)).toBe(1024);

    vi.stubEnv("NEXIQ_WORKER_HEAP_MB", "777");
    expect(readWorkerHeapMB(8)).toBe(777);
  });
});

describe("planWorkers", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    for (const key of ENV_KEYS) {
      delete process.env[key];
    }
    machine(8, 8);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("never oversubscribes the worker budget", () => {
    for (let packageCount = 1; packageCount <= 20; packageCount++) {
      const plan = planWorkers(packageCount);
      expect(plan.packageConcurrency).toBeGreaterThanOrEqual(1);
      expect(plan.fileWorkerThreads).toBeGreaterThanOrEqual(1);
      expect(
        plan.packageConcurrency * plan.fileWorkerThreads,
      ).toBeLessThanOrEqual(4);
    }
  });

  it("treats explicit fileWorkerThreads as a per-package ceiling", () => {
    // 10 packages, packageConcurrency 3, budget 4 → at most 1 thread/package.
    expect(
      planWorkers(10, { packageConcurrency: 3, fileWorkerThreads: 5 }),
    ).toEqual({ packageConcurrency: 3, fileWorkerThreads: 1 });
  });

  it("divides an explicit thread count across packages", () => {
    // Default packageConcurrency for 4 packages is 2 → 2 threads each.
    expect(planWorkers(4, { fileWorkerThreads: 8 })).toEqual({
      packageConcurrency: 2,
      fileWorkerThreads: 2,
    });
    // More concurrent packages means a smaller share each.
    expect(
      planWorkers(4, { packageConcurrency: 4, fileWorkerThreads: 8 }),
    ).toEqual({ packageConcurrency: 4, fileWorkerThreads: 1 });

    for (const packageCount of [2, 3, 4, 8, 16]) {
      const plan = planWorkers(packageCount, { fileWorkerThreads: 16 });
      expect(plan.fileWorkerThreads).toBeGreaterThanOrEqual(1);
      expect(
        plan.packageConcurrency * plan.fileWorkerThreads,
      ).toBeLessThanOrEqual(4);
    }
  });

  it("keeps a lower explicit thread count", () => {
    expect(planWorkers(4, { fileWorkerThreads: 1 })).toEqual({
      packageConcurrency: 2,
      fileWorkerThreads: 1,
    });
  });

  it("keeps an explicit thread count for a single package", () => {
    // The CLI passes cpus.length for single-package analysis and expects it.
    expect(planWorkers(1, { fileWorkerThreads: 8 })).toEqual({
      packageConcurrency: 1,
      fileWorkerThreads: 8,
    });
  });

  it("honours a single explicit option", () => {
    expect(planWorkers(10, { packageConcurrency: 1 })).toEqual({
      packageConcurrency: 1,
      fileWorkerThreads: 4,
    });
    expect(planWorkers(10, { fileWorkerThreads: 1 })).toEqual({
      packageConcurrency: 2,
      fileWorkerThreads: 1,
    });
  });

  it("respects an environment worker override", () => {
    vi.stubEnv("NEXIQ_TOTAL_WORKERS", "8");

    expect(planWorkers(1)).toEqual({
      packageConcurrency: 1,
      fileWorkerThreads: 8,
    });
    expect(planWorkers(20)).toEqual({
      packageConcurrency: 4,
      fileWorkerThreads: 2,
    });
  });
});
