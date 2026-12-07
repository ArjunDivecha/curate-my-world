/**
 * discovery/normalize/fsutil.js
 * Atomic JSON writing (temp file in the same directory, then rename) so a crash never leaves a
 * half-written file. Inputs: none. Output: whatever path the caller gives (always an absolute path).
 */
import fs from 'fs';
import path from 'path';

export function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

export const writeJsonAtomic = (file, obj, indent = 2) => writeFileAtomic(file, JSON.stringify(obj, null, indent));
