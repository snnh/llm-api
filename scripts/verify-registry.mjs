import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const raw = execFileSync(npm, ['view', `${pkg.name}@${pkg.version}`, 'version', 'dist-tags', 'deprecated', '--json'], {
  encoding: 'utf8',
  env: process.env,
});
const meta = JSON.parse(raw);
if (meta.version !== pkg.version) throw new Error(`registry version ${meta.version} != local ${pkg.version}`);
if (meta['dist-tags']?.latest !== pkg.version) {
  throw new Error(`latest is ${meta['dist-tags']?.latest}, expected ${pkg.version}`);
}
if (meta.deprecated) throw new Error(`${pkg.name}@${pkg.version} is deprecated: ${meta.deprecated}`);
console.log(`${pkg.name}@${pkg.version} is published and latest`);
