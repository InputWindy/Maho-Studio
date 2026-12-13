import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const root = join(import.meta.dirname, '..');

export function* sources() {
  const formats = '*.{md,json,mjs,js,cjs,py,html,css,d.ts}';
  const patterns = [formats, '{docs,src,sdk,plugins,scripts,test}/**/' + formats,
    '.gitattributes', '.gitignore', '.gitmodules', 'LICENSE'];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  for (const file of globSync(patterns, { cwd: root }).sort()) {
    let text;
    try {
      text = decoder.decode(readFileSync(join(root, file)));
    } catch (cause) {
      throw new Error('Cannot read UTF-8 from ' + file, { cause });
    }
    if (/^\uFEFF|\r/.test(text)) throw new Error('Expected LF and no BOM in ' + file);
    yield { file, text };
  }
}
