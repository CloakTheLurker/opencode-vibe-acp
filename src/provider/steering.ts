// Which prompt may end a running Vibe turn (§3.1).
//
// A steering message is a prompt delivered while a turn runs: OpenCode wakes the
// session so the message joins the conversation before the next model call. A Vibe
// turn is a whole agent run, and `session/prompt` takes no second prompt mid-run,
// so the provider must end the running turn for the message to be read.
//
// Not every prompt is the user writing. OpenChamber and this plugin's own tools
// send prompts on the agent's behalf: a page answer, a scheduled task, a subagent
// report. Those arrive mid-turn too, and canceling a turn for them would leave the
// work they answer unfinished. OpenChamber marks them in `metadata`, and this is
// the same test it uses for its own prompts (`isAgentPrompt` in its control plugin).

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Whether a prompt's metadata says an agent, not the user, wrote it. */
export function isAgentPrompt(metadata: unknown): boolean {
  const record = objectOf(metadata);
  if (record === undefined) return false;
  const promptedBy = objectOf(objectOf(record.openchamber)?.promptedBy)?.sessionID;
  const schedule = objectOf(record.schedule)?.id;
  return [promptedBy, schedule].some((value) => typeof value === "string" && value.trim() !== "");
}
