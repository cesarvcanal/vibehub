export const TEST_WORKER_CAP = 2;

export const TEST_WORKER_ENV: ReadonlyArray<readonly [string, string]> = [
  // external: Vitest até a 3 lê MAX/MIN_THREADS e MAX/MIN_FORKS; a 4 só lê VITEST_MAX_WORKERS (vitest.dev/guide/migration)
  ["VITEST_MAX_THREADS", String(TEST_WORKER_CAP)],
  ["VITEST_MIN_THREADS", "1"],
  ["VITEST_MAX_FORKS", String(TEST_WORKER_CAP)],
  ["VITEST_MIN_FORKS", "1"],
  ["VITEST_MAX_WORKERS", String(TEST_WORKER_CAP)],
];

export function testWorkerExports(): string {
  return TEST_WORKER_ENV.map(([name, value]) => `export ${name}=${value}; `).join("");
}

export function testWorkerTmuxArgs(): string[] {
  return TEST_WORKER_ENV.flatMap(([name, value]) => ["-e", `${name}=${value}`]);
}
