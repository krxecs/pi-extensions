import { writeFile } from "node:fs/promises";
import path from "node:path";

export async function writeSmokeProvider(agentDir, port) {
  await writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        smoke: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "test-only",
          models: [
            { id: "smoke-model", input: ["text", "image"], contextWindow: 8192, maxTokens: 128 },
          ],
        },
      },
    }),
  );
}
