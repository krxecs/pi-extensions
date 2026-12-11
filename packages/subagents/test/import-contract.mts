import {
  getSubagentsService,
  type Reply,
  type Request,
  type RunUpdate,
  type SubagentRecord,
  type SubagentsService,
} from "@pixt/subagents";

export function useDirectContract(): SubagentRecord | undefined {
  const service: SubagentsService | undefined = getSubagentsService();
  const id = service?.spawn("coding", "Review the plan", { foreground: false });
  return id ? service?.getRecord(id) : undefined;
}

export const ping: Request = { version: 1, requestId: "example", method: "ping", params: {} };
export function readSpawnReply(reply: Reply) {
  if (!reply.ok) return reply.error.code;
  if (reply.method === "spawn") return reply.result.record.id;
}
export function readUpdate(update: RunUpdate) {
  return update.raw?.data.type;
}

// @ts-expect-error Parent scope comes from Pi, not from request fields.
export const forgedPing: Request = { ...ping, parentSessionId: "someone-else" };
export function readReferenceOnlyField(record: SubagentRecord) {
  // @ts-expect-error Direct Pi RPC records do not expose a reference transcript.
  return record.outputFile;
}
