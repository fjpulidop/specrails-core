/**
 * `specrails-core/agent-runtime`: the provider executors, execution slots and the
 * project rules inventory. Sessions and host verification have their own entry
 * points (`specrails-core/agent-runtime/session`, `…/verification`).
 */
export * from './executor-types.js'
export { ExecutorRegistry, createExecutorRegistry, CliExecutor, buildCliInvocation, parseCliOutput, OpenAICompatibleExecutor, type ExecutorRegistryOptions } from './executors.js'
export { cliCapabilities, memoizedCliCapabilities, resetCliCapabilityMemo, settleEffort, settleRequestEffort, effortSettlementNote, unknownCapabilities, type EffortResolution, type EffortSettlement } from './capabilities.js'
export { RUNTIME_API_VERSION, RUNTIME_CAPABILITIES, CORE_PACKAGE_VERSION } from './cli.js'
export {
  RULES_FILE, RULES_INVENTORY_VERSION, readRulesInventory, runRulesInventory,
  type ProjectRule, type RulesClassification, type RulesClassifier, type RulesGate, type RulesInventory, type RulesInventoryOptions,
} from './project-rules.js'
export {
  MACHINE_SLOT_SCOPE, MAX_SLOT_CAPACITY, SLOTS_ROOT_ENV, SLOT_CLASS_FILE, SLOT_HELD_ENV, SLOT_LABEL_ENV, SLOT_SCOPE_ENV, SlotUsageError, SlotWaitTimeoutError,
  acquireSlots, declareSlotClass, executionSlotsRoot, holderAlive, readSlotClass, releaseStaleSlots, resolveSlotClass, slotClassProblem, slotStatus,
  type AcquireSlotsOptions, type SlotClassDeclaration, type SlotClassStatus, type SlotHolderInfo, type SlotLease, type SlotLeaseEntry, type SlotOwnerRecord, type SlotProbes,
  type SlotQueueEvent, type SlotStatusReport,
} from './execution-slots.js'
