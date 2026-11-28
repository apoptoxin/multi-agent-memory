import { ConsolidationEngine } from './core/consolidation.mjs';
import { PrecisionRouter } from './core/router.mjs';
import { ShortTermProcessor } from './core/short_term.mjs';
import { buildWorkTimeline } from './core/timeline.mjs';
import { MemoryIndexer } from './index/indexer.mjs';
import { SessionStateStore } from './storage/session_state.mjs';
import { MemoryStore } from './storage/store.mjs';

export function createMemoryRuntime(overrideHome, { autoInit = true } = {}) {
  const store = new MemoryStore(overrideHome);
  if (autoInit) {
    store.init({ initGit: true });
  }
  const sessionState = new SessionStateStore(store.paths.sessionDb);
  const indexer = new MemoryIndexer(store);
  indexer.sync();

  const shortTerm = new ShortTermProcessor(store, sessionState);
  const router = new PrecisionRouter(store, indexer);
  const consolidation = new ConsolidationEngine(store, indexer);

  return {
    config: store.config,
    paths: store.paths,
    store,
    sessionState,
    indexer,
    shortTerm,
    router,
    consolidation,
    getWorkTimeline(options = {}) {
      return buildWorkTimeline(store, options);
    },
    close() {
      indexer.close();
      sessionState.close();
    },
  };
}
