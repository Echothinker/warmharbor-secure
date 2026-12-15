/**
 * CCMS SurfCore Extension Module wrapper.
 * Wraps the zero-dependency CCMS engine (`./server/ccms-engine.mjs`) + 34 frozen V2.2 core modules (`./core/`).
 */
import path from 'node:path';
import { CcmsEngine, PLUGIN_VERSION, CORE_MODULE_COUNT } from './server/ccms-engine.mjs';

export { PLUGIN_VERSION, CORE_MODULE_COUNT };
export { parseScope } from './server/ccms-engine.mjs';

export function createCcmsModule({ dataDir, now = () => Date.now() }) {
  if (typeof dataDir !== 'string' || !dataDir.trim() || !path.isAbsolute(dataDir)) {
    throw Object.assign(new Error('CCMS SurfCore pack requires an absolute options.dataDir'), { code: 'CCMS_INVALID_DATA_DIR' });
  }
  return new CcmsEngine({ dataDir: path.resolve(dataDir), now });
}
