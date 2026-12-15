import fs from 'node:fs';
import path from 'node:path';

const idPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const deviceName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

export function isSafeId(value) {
  return typeof value === 'string' && idPattern.test(value) && !deviceName.test(value);
}

export function assertSafeId(value, label = 'roleId') {
  if (!isSafeId(value)) throw Object.assign(new Error(`Invalid ${label}: use 1–64 lowercase letters, digits, "_" or "-", starting with a letter or digit. Reserved device names are forbidden.`), { code: 'CCMS_INVALID' });
  return value;
}

// Check the configured root and each existing component before entering a managed path.
export function assertStoragePath(root, target) {
  if (typeof target === 'string' && /^[\\/]{2}/.test(target)) throw Object.assign(new Error('Network and device paths are forbidden'), { code: 'CCMS_FORBIDDEN' });
  if (typeof target !== 'string' || !path.isAbsolute(target)) {
    throw Object.assign(new Error('Expected an absolute local storage path'), { code: 'CCMS_INVALID' });
  }
  // Inspect the spelling before path.relative resolves parent components or Windows opens a device.
  const components = target.slice(path.parse(target).root.length).split(/[\\/]/);
  if (components.some((part) => /[. ]$|[:\x00-\x1f]|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part))) {
    throw Object.assign(new Error('Invalid storage path component'), { code: 'CCMS_INVALID' });
  }
  const relative = path.relative(root, target);
  const parts = relative ? relative.split(path.sep) : [];
  if (parts[0] === '..' || path.isAbsolute(relative)) throw Object.assign(new Error('Path is outside the CCMS data directory'), { code: 'CCMS_FORBIDDEN' });
  let current = root;
  for (let i = 0; i <= parts.length; i++) {
    const st = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink() || (i < parts.length && !st.isDirectory())) {
      throw Object.assign(new Error('Linked storage paths are forbidden'), { code: 'CCMS_FORBIDDEN' });
    }
    if (i < parts.length) current = path.join(current, parts[i]);
  }
}
