export { compileRuleWorkspace } from "./rule-compiler.ts";
export type { RuleCompilation, RuleDiagnostic } from "./rule-compiler.ts";
export { detectRuleDependencies } from "./rule-dependencies.ts";

export { attributeType, createRuleSdk, type RuleCatalog } from "./check-sdk.ts";
export {
  createCheckRunner,
  type CheckEvaluationOptions,
  type CheckInvocation,
  type CheckNode,
  type CheckRead,
  type CheckReading,
} from "./check-runner.ts";
export {
  createAlertRunner,
  type AlertEvaluationOptions,
  type AlertInvocation,
  type AlertNode,
  type AlertProbeSnapshot,
  type AlertRead,
  type AlertReading,
} from "./alert-runner.ts";
export {
  createNotificationPolicyRunner,
  type NotificationPolicyEventInput,
  type NotificationPolicyInvocation,
  type NotificationPolicyNode,
  type NotificationPolicyOptions,
} from "./notification-policy-runner.ts";
export {
  createProbeRunner,
  type ProbeEvaluationOptions,
  type ProbeInvocation,
  type ProbeNode,
  type ProbeRead,
  type ProbeReading,
} from "./probe-runner.ts";
export {
  createRuleScript,
  ruleStepBudget,
  ruleStepBudgetBase,
  ruleStepBudgetPerNode,
  ruleWallClockLimitMs,
  type RuleExecution,
  type RuleExecutionErrorCode,
  type RuleMeasurement,
} from "./rule-vm.ts";
export {
  createLensRunner,
  type LensAlertSnapshot,
  type LensRead,
  type LensReading,
  type LensNode,
  type LensContext,
} from "./lens-runner.ts";
export {
  unobservedKeyDiagnostic,
  unobservedLensKeyDiagnostic,
} from "./rule-diagnostics.ts";
