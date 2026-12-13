import { execFileSync } from 'node:child_process';
import { root, sources } from './sources.mjs';

let modules = 0;
let files = 0;
for (const { file } of sources()) {
  files++;
  if (/\.[cm]?js$/.test(file)) {
    execFileSync(process.execPath, ['--check', file], { cwd: root, stdio: 'inherit' });
    modules++;
  }
}
if (!modules) throw new Error('No JavaScript modules found');
console.log('Checked %d text files, including %d JavaScript modules.', files, modules);
