import { mkdir, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { removeDirectory } from "./cleanup.mjs";
import { writeSmokeProvider } from "./smoke-provider.mjs";
import { sse } from "./sse.mjs";

/**
 * Shared smoke-provider fixture: planner bodies (matched by `isPlannerBody`) get
 * `plannerContent(body)`; coding bodies get `codingContent(body)` unless
 * `destroyCoding`. Returns the temp directory, agent dir, recorded bodies,
 * request counts, and a close that stops the server and removes the directory.
 */
export async function createProviderFixture({
  prefix,
  isPlannerBody,
  plannerContent,
  codingContent = () => "BACKGROUND_OK",
  destroyCoding = false,
  codingDelayMs = 0,
  plannerDelayMs = 0,
}) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  const agentDir = path.join(directory, "agent");
  await mkdir(agentDir);
  const plannerBodies = [];
  const codingBodies = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (isPlannerBody(body)) {
        plannerBodies.push(body);
        setTimeout(() => res.end(sse(plannerContent(body))), plannerDelayMs);
        return;
      }
      codingBodies.push(body);
      setTimeout(() => {
        if (destroyCoding) {
          res.destroy();
          return;
        }
        if (res.destroyed || res.writableEnded) return;
        try {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(sse(codingContent(body)));
        } catch {
          // The child may already be aborted; the connection teardown owns the rest.
        }
      }, codingDelayMs);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  await writeSmokeProvider(agentDir, server.address().port);
  return {
    directory,
    agentDir,
    plannerBodies,
    codingBodies,
    plannerRequests: () => plannerBodies.length,
    codingRequests: () => codingBodies.length,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await removeDirectory(directory);
    },
  };
}
