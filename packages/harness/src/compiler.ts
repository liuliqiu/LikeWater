import { ALL_TOOL_NAMES, type HarnessSpec, HarnessSpecSchema } from "@likewater/core";

export const ALLOWED_SLOTS = ["input", "tools", "workspace", "acceptance"] as const;
export type HarnessSlot = (typeof ALLOWED_SLOTS)[number];

export interface CompiledHarness {
  spec: HarnessSpec;
  allowedTools: string[];
  slots: string[];
  render(vars: Partial<Record<HarnessSlot, string>>): string;
}

export class HarnessCompileError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Harness failed validation/lint:\n- ${issues.join("\n- ")}`);
    this.name = "HarnessCompileError";
    this.issues = issues;
  }
}

export function extractSlots(template: string): string[] {
  const slots: string[] = [];
  const regex = /\{\{\s*([^{}]+?)\s*\}\}/g;
  let match: RegExpExecArray | null = regex.exec(template);
  while (match) {
    const name = match[1]?.trim() ?? "";
    if (name && !slots.includes(name)) slots.push(name);
    match = regex.exec(template);
  }
  return slots;
}

export interface CompileHarnessOptions {
  /** Additional allowed tool names (e.g. custom tools loaded from `<root>/tools/`). */
  extraToolNames?: string[];
}

export function lintHarness(spec: HarnessSpec, options: CompileHarnessOptions = {}): string[] {
  const issues: string[] = [];
  const slots = extractSlots(spec.systemTemplate);
  for (const slot of slots) {
    if (!(ALLOWED_SLOTS as readonly string[]).includes(slot)) {
      issues.push(`invalid slot {{${slot}}}; allowed slots: ${ALLOWED_SLOTS.join(", ")}`);
    }
  }
  const allowedToolSet = new Set<string>([...ALL_TOOL_NAMES, ...(options.extraToolNames ?? [])]);
  for (const tool of spec.tools.allow) {
    if (!allowedToolSet.has(tool)) {
      issues.push(
        `tool "${tool}" is not in the tool registry whitelist (${[...allowedToolSet].join(", ")})`,
      );
    }
  }
  if (spec.maxTurns > 100) {
    issues.push(`maxTurns ${spec.maxTurns} exceeds limit 100`);
  }
  if (spec.level === "tight" && (!spec.steps || spec.steps.length === 0)) {
    issues.push("tight harness must define at least one step");
  }
  const hasAcceptance = slots.includes("acceptance") || Boolean(spec.outputSchema);
  if (!hasAcceptance) {
    issues.push("harness must include an {{acceptance}} slot or declare outputSchema");
  }
  if (spec.outputSchema && spec.outputSchema.trim().length === 0) {
    issues.push("outputSchema must not be empty");
  }
  const stepIds = new Set<string>();
  for (const step of spec.steps ?? []) {
    if (stepIds.has(step.id)) issues.push(`duplicate step id "${step.id}"`);
    stepIds.add(step.id);
  }
  for (const checkpoint of spec.checkpoints ?? []) {
    if (checkpoint.afterStep && !stepIds.has(checkpoint.afterStep)) {
      issues.push(`checkpoint references unknown step "${checkpoint.afterStep}"`);
    }
  }
  if (spec.id.trim().length === 0) issues.push("id must not be empty");
  if (spec.createdBy !== "hand" && spec.createdBy !== "generated") {
    issues.push("createdBy must be hand or generated");
  }
  return issues;
}

export function compileHarness(
  input: unknown,
  options: CompileHarnessOptions = {},
): CompiledHarness {
  const parsed = HarnessSpecSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`,
    );
    throw new HarnessCompileError(issues);
  }
  const spec = parsed.data;
  const issues = lintHarness(spec, options);
  if (issues.length > 0) throw new HarnessCompileError(issues);
  const slots = extractSlots(spec.systemTemplate);
  return {
    spec,
    allowedTools: [...spec.tools.allow],
    slots,
    render(vars) {
      return spec.systemTemplate.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, rawName: string) => {
        const name = rawName.trim() as HarnessSlot;
        return vars[name] ?? "";
      });
    },
  };
}
