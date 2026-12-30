import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = await mkdtemp(path.join(os.tmpdir(), 'z-reader-perf-'));
const children = [];
const bindAddress = '127.0.0.1';
const port = await new Promise((resolve, reject) => {
  const server = createServer();
  server.on('error', reject);
  server.listen(0, bindAddress, () => {
    const value = server.address().port;
    server.close(() => resolve(value));
  });
});
// Playwright's API client only sends Secure cookies over HTTP on localhost names.
const baseURL = `http://localhost:${port}`;
const env = {
  ...process.env,
  Z_READER_PERF_BASE_URL: baseURL,
  Z_READER_PERF_STORAGE_STATE: path.join(temp, 'library-state.json'),
  FRONTEND_DIR: path.join(root, 'dist'),
  ACCESS_PASSWORD: 'Production-perf-12345',
  APP_HOST: bindAddress,
  APP_PORT: String(port),
  DB_PATH: path.join(temp, 'library.db'),
  UPLOAD_DIR: path.join(temp, 'uploads'),
  RENDER_CACHE_DIR: path.join(temp, 'render-cache'),
  BACKUP_INTERVAL_HOURS: '0',
  METRICS_ENABLED: 'true',
  ALLOWED_ORIGINS: baseURL,
  GIN_MODE: 'release',
};
function start(command, args, cwd = root) {
  const child = spawn(command, args, { cwd, env, stdio: 'inherit',
    detached: process.platform !== 'win32' });
  children.push(child);
  return child;
}
function completed(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0
      ? resolve() : reject(new Error(`Process failed: ${code ?? signal}`)));
  });
}
async function ready(url, child, contentType) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Server exited: ${url}`);
    }
    try {
      const response = await fetch(url, {
        headers: { accept: contentType },
        signal: AbortSignal.timeout(1000),
      });
      const actual = response.headers.get('content-type')?.split(';')[0];
      await response.body?.cancel();
      if (response.ok && actual === contentType) return;
    } catch { /* Wait for server startup. */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Server did not serve ${contentType}: ${url}`);
}
async function cleanup() {
  await Promise.all(children.filter(child => child.exitCode === null).map(child =>
    new Promise(resolve => {
      const kill = signal => {
        try {
          if (process.platform === 'win32') child.kill(signal);
          else process.kill(-child.pid, signal);
        } catch { /* Already exited. */ }
      };
      const timeout = setTimeout(() => kill('SIGKILL'), 5000);
      child.once('exit', () => { clearTimeout(timeout); resolve(); });
      kill('SIGTERM');
    })));
  await rm(temp, { recursive: true, force: true });
}
process.once('SIGINT', () => { void cleanup().then(() => process.exit(130)); });
process.once('SIGTERM', () => { void cleanup().then(() => process.exit(143)); });
try {
  const binary = path.join(temp, 'backend');
  await completed(start('go', ['build', '-tags', 'go_json', '-o', binary, '.'], path.join(root, '../backend')));
  await completed(start('npm', ['run', 'build']));
  await completed(start('npm', ['run', 'test:js-budget']));
  const backend = start(binary, [], temp);
  await ready(`${baseURL}/readyz`, backend, 'application/json');
  await ready(`${baseURL}/login`, backend, 'text/html');
  await completed(start(process.execPath, ['node_modules/@playwright/test/cli.js', 'test',
    '--config=playwright.performance.config.ts', ...process.argv.slice(2)]));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await cleanup();
}
