/**
 * Adds explicit file extensions to the relative imports in `dist`.
 *
 * The sources use extensionless imports, and `tsc` copies them as they are.
 * Node's ES module loader needs full file names, so without this step the
 * built package only loads through a bundler.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
const specifier = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"]+)\2/g;

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

for (const file of walk(dist).filter((f) => f.endsWith('.js') || f.endsWith('.d.ts'))) {
  const source = readFileSync(file, 'utf8');
  const output = source.replace(specifier, (match, keyword, quote, path) => {
    if (path.endsWith('.js')) return match;
    const target = resolve(dirname(file), path);
    if (existsSync(`${target}.js`)) return `${keyword}${quote}${path}.js${quote}`;
    if (existsSync(join(target, 'index.js'))) return `${keyword}${quote}${path}/index.js${quote}`;
    throw new Error(`${file}: cannot resolve ${path}`);
  });
  if (output !== source) writeFileSync(file, output);
}
