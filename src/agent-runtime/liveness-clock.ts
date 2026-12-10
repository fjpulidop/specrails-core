/**
 * Limits that count awake time: the clock, the watch and the manual clock for
 * tests and machine-sleep fixtures.
 *
 * The implementation lives in `pipeline/pipeline-state.ts`, which is also
 * shipped and loaded as a single self-contained module and therefore cannot
 * import this one. Role transports import from here.
 */
export {
  AwakeWatch, DEFAULT_LIVENESS_TICK_MS, DEFAULT_SUSPEND_TOLERANCE_MS, manualLivenessClock, suspendNote, systemLivenessClock,
  type AwakeLimit, type AwakeResume, type AwakeSnapshot, type AwakeWatchOptions, type LivenessClock, type ManualLivenessClock,
} from '../pipeline/pipeline-state.js'
