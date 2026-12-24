import { z } from "zod";
import type { ToolExecutionContext, ToolExecutionResult } from "./executor";
import { executeValidatedTool } from "../common/validate";
import { isValidSubagentName } from "../subagent";

const subagentSchema = z.strictObject({
  description: z.string().trim().min(1, "description must not be empty."),
  prompt: z.string().refine((value) => value.trim().length > 0, "prompt must not be empty."),
  name: z
    .string()
    .refine(
      isValidSubagentName,
      "Invalid subagent name. Use 1–32 lowercase letters, digits or hyphens starting with a letter. lead is reserved."
    )
    .optional(),
});

export async function handleSubagentTool(
  args: Record<string, unknown>,
  context: ToolExecutionContext
): Promise<ToolExecutionResult> {
  return executeValidatedTool("subagent", subagentSchema, args, context, async (task, toolContext) => {
    if (!toolContext.onSpawnSubagent) {
      return { ok: false, name: "subagent", error: "Subagent delegation is unavailable." };
    }
    const child = toolContext.onSpawnSubagent(toolContext.toolCall.id, task);
    return { ok: true, name: "subagent", output: "started subagent " + child.name, metadata: { subagent: child } };
  });
}
