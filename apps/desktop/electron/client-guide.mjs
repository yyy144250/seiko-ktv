import {readFileSync} from 'node:fs';

/** Static reference only. Reading the guide must never open or migrate a project. */
export function clientGuide() {
  return readFileSync(new URL('../shared/client-guide.md',import.meta.url),'utf8');
}
