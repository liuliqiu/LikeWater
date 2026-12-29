import { z } from "zod";

/** Target kinds for handoff routing (issue #35; leaf module to avoid import cycles). */
export const HandoffTargetKindSchema = z.enum(["internal", "acp", "a2a", "human", "restart"]);
export type HandoffTargetKind = z.infer<typeof HandoffTargetKindSchema>;

export const HandoffTargetRefSchema = z.object({
  targetId: z.string().min(1),
  kind: HandoffTargetKindSchema,
  modelId: z.string().min(1).optional(),
  harnessId: z.string().min(1).optional(),
  agentId: z.string().min(1).optional(),
  label: z.string().optional(),
});
export type HandoffTargetRef = z.infer<typeof HandoffTargetRefSchema>;
