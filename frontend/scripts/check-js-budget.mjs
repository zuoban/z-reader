import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const frontendRoot = fileURLToPath(new URL('../', import.meta.url));
const entryKey = 'index.html';
const routes = {
  home: 'src/app/page.tsx',
  login: 'src/app/login/route.tsx',
  shelf: 'src/app/shelf/route.tsx',
  reader: 'src/app/read/[id]/route.tsx',
};
const assetGroups = { firstScreenJs: 'JS', firstScreenCss: 'CSS' };
const description =
  'First-screen JS and CSS budgets from the Vite entry and route chunks. ' +
  'maxBytes is ~10% headroom over the recorded baseline.';

const { values } = parseArgs({
  options: {
    print: { type: 'boolean' },
    write: { type: 'boolean' },
    'dist-dir': { type: 'string' },
    budget: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log(`Usage: node scripts/check-js-budget.mjs [--print|--write] [--dist-dir=PATH] [--budget=PATH]

Measures emitted JavaScript and CSS loaded by the SPA entry and each route's static imports
using the Vite manifest under dist/. Compares the results to performance-budget.json.

  --print   Print the measured budget JSON and exit
  --write   Write measured values (with 10% headroom) to the budget file
`);
  process.exit(0);
}

if (values.print && values.write) throw new Error('Use either --print or --write, not both.');

const buildDir = path.resolve(values['dist-dir'] ?? path.join(frontendRoot, 'dist'));
const budgetPath = path.resolve(values.budget ?? path.join(frontendRoot, 'performance-budget.json'));
const measured = await measureFirstScreenAssets(buildDir);

if (values.print) {
  process.stdout.write(`${JSON.stringify(toBudgetDocument(measured), null, 2)}\n`);
  process.exit(0);
}

if (values.write) {
  const previous = JSON.parse(await readFile(budgetPath, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return '{}';
  }));
  const baseline = toBudgetDocument(measured);
  // Updating asset measurements must retain independently configured browser budgets.
  const document = {
    ...baseline,
    ...previous,
    description: baseline.description,
    firstScreenJs: baseline.firstScreenJs,
    firstScreenCss: baseline.firstScreenCss,
  };
  await writeFile(budgetPath, `${JSON.stringify(document, null, 2)}\n`);
  console.log(`Wrote frontend asset budget baseline to ${path.relative(frontendRoot, budgetPath)}`);
  for (const [group, label] of Object.entries(assetGroups)) {
    for (const [route, entry] of Object.entries(document[group])) {
      console.log(
        `  ${label} ${route}: ${formatBytes(entry.bytes)} ` +
        `(max ${formatBytes(entry.maxBytes)}, ${entry.files} files)`
      );
    }
  }
  process.exit(0);
}

const expected = JSON.parse(await readFile(budgetPath, 'utf8'));
validateBudget(expected, measured);

for (const [group, label] of Object.entries(assetGroups)) {
  if (!expected[group]) continue;
  console.log(`Frontend first-screen ${label} budget check passed:`);
  for (const [route, entry] of Object.entries(measured[group])) {
    const budget = expected[group][route];
    const limit = budget ? ` / ${formatBytes(budget.maxBytes)}` : ' (no budget)';
    console.log(`  ${route}: ${formatBytes(entry.bytes)}${limit} (${entry.files} files)`);
  }
}

async function measureFirstScreenAssets(buildDir) {
  const [manifestJson, html] = await Promise.all([
    readBuildFile(buildDir, '.vite/manifest.json'),
    readBuildFile(buildDir, entryKey),
  ]);
  const manifest = JSON.parse(manifestJson);
  const shellAssets = collectManifestAssets(manifest, entryKey);
  const htmlAssets = collectHtmlAssets(html);
  const entry = manifest[entryKey];
  if (!entry.isEntry || !htmlAssets.moduleScripts.has(entry.file)) {
    throw new Error(`Vite entry ${entry.file} is not a module script in ${entryKey}`);
  }
  for (const file of shellAssets) {
    if (assetGroup(file) === 'firstScreenCss' && !htmlAssets.stylesheets.has(file)) {
      throw new Error(`Vite entry stylesheet ${file} is not linked in ${entryKey}`);
    }
  }
  // Explicit preloads or styles can also trigger a download without a manifest import.
  for (const file of htmlAssets.files) shellAssets.add(file);

  const firstScreenJs = {};
  const firstScreenCss = {};
  const sizes = new Map();
  for (const [route, key] of Object.entries(routes)) {
    const routeAssets = collectManifestAssets(manifest, key);
    if (assetGroup(manifest[key].file) !== 'firstScreenJs') {
      throw new Error(`Vite route ${key} does not emit a JavaScript chunk`);
    }
    const js = { bytes: 0, files: 0 };
    const css = { bytes: 0, files: 0 };
    for (const file of new Set([...shellAssets, ...routeAssets])) {
      const group = assetGroup(file);
      if (!group) continue;
      if (!sizes.has(file)) sizes.set(file, await assetSize(buildDir, file));
      const total = group === 'firstScreenJs' ? js : css;
      total.bytes += sizes.get(file);
      total.files += 1;
    }
    firstScreenJs[route] = js;
    firstScreenCss[route] = css;
  }
  return { firstScreenJs, firstScreenCss };
}

async function readBuildFile(buildDir, file) {
  const diskPath = path.join(buildDir, file);
  try {
    return await readFile(diskPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`Missing Vite build file at ${diskPath}. Run "npm run build" first.`);
  }
}

function collectManifestAssets(manifest, entry) {
  const files = new Set();
  const seen = new Set();
  function visit(key) {
    if (seen.has(key)) return;
    seen.add(key);
    const chunk = manifest[key];
    if (typeof chunk?.file !== 'string' || !chunk.file) {
      throw new Error(`Missing chunk or file in Vite manifest: ${key}`);
    }
    files.add(chunk.file);
    for (const file of chunk.css ?? []) files.add(file);
    // Only the route's initial imports are needed; feature-level lazy chunks are not.
    for (const dependency of chunk.imports ?? []) visit(dependency);
  }
  visit(entry);
  return files;
}

function collectHtmlAssets(html) {
  const origin = new URL('https://build.invalid');
  const files = new Set();
  const moduleScripts = new Set();
  const stylesheets = new Set();
  const tags = /<!--[\s\S]*?-->|<(script|link)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
  const attributes = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  for (const [, tag, raw] of html.matchAll(tags)) {
    if (!tag) continue;
    const attrs = Object.fromEntries([...raw.matchAll(attributes)].map(
      ([, name, double, single, unquoted]) => [name.toLowerCase(), double ?? single ?? unquoted ?? '']
    ));
    const script = tag.toLowerCase() === 'script';
    const rel = attrs.rel?.toLowerCase().split(/\s+/) ?? [];
    const stylesheet = rel.includes('stylesheet');
    const preload = rel.includes('modulepreload') ||
      (rel.includes('preload') && ['script', 'style'].includes(attrs.as?.toLowerCase()));
    const reference = script ? attrs.src : (stylesheet || preload) && attrs.href;
    if (!reference) continue;
    const url = new URL(reference, origin);
    if (url.origin !== origin.origin) continue;
    const file = decodeURIComponent(url.pathname.slice(1));
    const group = assetGroup(file);
    if (!group) continue;
    files.add(file);
    if (script && group === 'firstScreenJs' && attrs.type?.toLowerCase() === 'module') {
      moduleScripts.add(file);
    }
    if (!script && stylesheet && group === 'firstScreenCss') stylesheets.add(file);
  }
  return { files, moduleScripts, stylesheets };
}

function assetGroup(file) {
  const ext = path.extname(file);
  if (ext === '.js' || ext === '.mjs') return 'firstScreenJs';
  if (ext === '.css') return 'firstScreenCss';
}

async function assetSize(buildDir, file) {
  const diskPath = path.resolve(buildDir, file);
  const relative = path.relative(buildDir, diskPath);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Vite asset is outside ${buildDir}: ${file}`);
  }
  const info = await stat(diskPath).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`Referenced Vite asset missing on disk: ${file} -> ${diskPath}`);
  });
  if (!info.isFile()) throw new Error(`Referenced Vite asset is not a file: ${diskPath}`);
  return info.size;
}

function toBudgetDocument(measured) {
  const document = { schema: 1, description };
  for (const group of Object.keys(assetGroups)) {
    document[group] = Object.fromEntries(Object.entries(measured[group]).map(([route, entry]) => [
      route,
      { ...entry, maxBytes: Math.ceil(entry.bytes * 1.1) },
    ]));
  }
  return {
    ...document,
    webVitals: {
      login: { lcpMsMax: 3500, clsMax: 0.1 },
      shelf: { lcpMsMax: 4000, clsMax: 0.15, inpMsMax: 300 },
    },
    offline: {
      staticShellRoutes: ['/', '/login', '/manifest.json'],
      minHitRate: 0.8,
    },
  };
}

function validateBudget(expected, measured) {
  if (expected.schema !== 1 || !expected.firstScreenJs) {
    throw new Error('Unsupported performance budget format (expected schema 1)');
  }

  const failures = [];
  for (const [group, label] of Object.entries(assetGroups)) {
    if (!expected[group]) continue;
    for (const [route, actual] of Object.entries(measured[group])) {
      const budget = expected[group][route];
      // Report the reader's size without requiring a threshold in existing budgets.
      if (route === 'reader' && budget === undefined) continue;
      if (!Number.isFinite(budget?.maxBytes) || budget.maxBytes < 0) {
        failures.push(`Budget is missing a valid ${group}.${route}.maxBytes`);
      } else if (actual.bytes > budget.maxBytes) {
        failures.push(
          `${route} first-screen ${label} is ${formatBytes(actual.bytes)}, ` +
          `exceeds max ${formatBytes(budget.maxBytes)} ` +
          `(+${formatBytes(actual.bytes - budget.maxBytes)})`
        );
      }
    }
  }
  if (failures.length === 0) return;

  console.error('Frontend first-screen asset budget check failed:');
  for (const failure of failures) console.error(`  - ${failure}`);
  console.error(
    'Re-measure with "npm run test:js-budget:baseline" only after intentional size changes, ' +
    'and explain regressions >10% in the PR.'
  );
  process.exit(1);
}

function formatBytes(value) {
  return `${value} bytes (${(value / 1024).toFixed(1)} KiB)`;
}
