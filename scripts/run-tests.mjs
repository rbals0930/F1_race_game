import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildSync } from 'esbuild';

const tempDir = mkdtempSync(join(tmpdir(), 'f1-sim-test-'));
const outFile = join(tempDir, 'verify-sim.mjs');

try {
  // TypeScript 시뮬레이션 회귀 스위트를 ESM 번들로 컴파일한 뒤 Node로 실행한다.
  buildSync({
    entryPoints: [resolve(process.cwd(), 'scripts/verify-sim.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: outFile,
    external: ['node:*'],
    logLevel: 'silent',
  });

  const result = spawnSync(process.execPath, [outFile], {
    cwd: process.cwd(),
    stdio: 'inherit',
  });

  process.exitCode = result.status ?? 1;
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
