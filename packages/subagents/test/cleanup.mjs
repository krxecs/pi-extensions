import { rm } from "node:fs/promises";

/**
 * Removes a work directory whose in-process extension may still be landing
 * housekeeping writes — the journal persist tail and the lease release marker
 * land after a workflow run is observably terminal. Retries the ENOTEMPTY race
 * between teardown and those writes, bounded so a stuck writer still fails.
 */
export async function removeDirectory(directory) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 19 || error?.code !== "ENOTEMPTY") throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}
