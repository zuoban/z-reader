import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { probePort, resolveBackendPort } from './dev.mjs';

function check(name, ok, detail, optional = false) {
  const state = ok ? 'OK' : optional ? 'WARN' : 'FAIL';
  console.log(`[${state}] ${name}  ${detail}`);
  if (!ok && !optional) process.exitCode = 1;
}

function version(command, ...args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 5000 });
  return result.status === 0 ? result.stdout.trim() : '';
}

const go = version('go', 'version');
const required = readFileSync('backend/go.mod', 'utf8').match(/^go (\S+)/m)[1];
const installed = go.match(/go(\d+\.\d+(?:\.\d+)?)/)?.[1];
check('Go', installed && installed.localeCompare(required, 'en', { numeric: true }) >= 0,
  `${go || 'missing'} (>= ${required})`);
const [major, minor] = process.versions.node.split('.').map(Number);
check('Node', major > 22 || (major === 22 && minor >= 13), `${process.version} (CI uses Node 22)`);
const npm = version('npm', '--version');
check('npm', Boolean(npm), npm || 'missing');
const docker = version('docker', 'info', '--format', '{{.ServerVersion}}');
check('Docker', Boolean(docker), docker || 'optional, engine unavailable', true);
const installedVite = existsSync('frontend/node_modules/.bin/vite');
check('Frontend', installedVite, installedVite ? 'Vite installed' : 'run make setup', true);
try {
  const { port, preferredPort } = await resolveBackendPort(process.cwd());
  check('Go port', port === preferredPort || !preferredPort, `${preferredPort} → ${port}`, true);
  await probePort(3000);
  check('Vite port', true, '3000');
} catch (error) {
  check('Development ports', false, error.message, error.code === 'EADDRINUSE');
}
