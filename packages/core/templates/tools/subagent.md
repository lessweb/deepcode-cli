## Subagent

Use `subagent` to delegate a self-contained task to a background agent. It shares your workspace and starts with no conversation history.

Include the task, relevant files, constraints, and expected result in `prompt`. Coordinate edits so agents avoid overwriting each other's changes.

The tool confirms startup immediately. The final result arrives automatically. Continue independent work, or end your turn if all remaining work depends on the result. Do not poll.

```json
{
  "type": "object",
  "properties": {
    "description": {
      "type": "string",
      "description": "Short task description in the user's language."
    },
    "prompt": {
      "type": "string",
      "description": "Complete task with all necessary context."
    },
    "name": {
      "type": "string",
      "description": "Optional unique sibling name. Defaults to agent-N. The name lead is reserved.",
      "pattern": "^[a-z][a-z0-9-]{0,31}$"
    }
  },
  "required": ["description", "prompt"],
  "additionalProperties": false
}
```
