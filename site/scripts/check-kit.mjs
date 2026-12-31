// Fails if a file shared by all websites of maschinenlesbar.org was edited here. The originals
// are in kit/ of maschinenlesbar-org/maschinenlesbar-org.github.io: change them there and copy
// them with `node kit/sync.mjs`. kit.json lists the shared files and their checksums.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Checksum of a text; the line endings of a Windows checkout don't count. */
export const checksumOf = (text) => createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex');
export const checksum = (file) => checksumOf(readFileSync(file, 'utf8'));

/** The shared files in a site folder that are missing or not as the kit delivered them. */
export const changedFiles = (site, files) =>
  Object.keys(files).filter((name) => {
    const file = join(site, name);
    return !existsSync(file) || checksum(file) !== files[name];
  });

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(self)) {
  const site = join(dirname(self), '..');
  const { version, files } = JSON.parse(readFileSync(join(site, 'kit.json'), 'utf8'));
  const changed = changedFiles(site, files);
  if (changed.length > 0) {
    console.error(`Shared files edited or missing here (kit version ${version}):`);
    for (const name of changed) console.error(`  site/${name}`);
    console.error('Change them in kit/ of maschinenlesbar-org.github.io, then run "node kit/sync.mjs" there.');
    process.exit(1);
  }
  console.log(`Kit version ${version}: ${Object.keys(files).length} shared files unchanged`);
}
