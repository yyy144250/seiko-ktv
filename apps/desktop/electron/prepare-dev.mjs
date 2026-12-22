import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const plist = path.join(here, '../node_modules/electron/dist/Electron.app/Contents/Info.plist');
if (process.platform === 'darwin' && existsSync(plist)) {
  for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
    try { execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} seiko`, plist]); }
    catch { execFileSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string seiko`, plist]); }
  }
}
