import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/** Builds a minimal saved-definition envelope shared by the workflow tests. */
export function savedDefinition({
  name = "only",
  scope = "project",
  stepId = "only",
  prompt = "Reply BACKGROUND_OK",
  inputSchema = { type: "object", properties: {} },
  settings,
} = {}) {
  return {
    version: 1,
    name,
    scope,
    inputSchema,
    source: {
      kind: "dag",
      plan: {
        version: 1,
        steps: [
          {
            id: stepId,
            prompt,
            profile: "coding",
            dependsOn: [],
            ...(settings === undefined ? {} : { settings }),
          },
        ],
      },
    },
  };
}

/** Writes a definition to <directory>/.pixt/definitions/<name>.json. */
export async function writeSavedDefinition(directory, value) {
  const root = path.join(directory, ".pixt", "definitions");
  await mkdir(root, { recursive: true });
  const file = path.join(root, `${value.name}.json`);
  await writeFile(file, JSON.stringify(value));
  return file;
}
