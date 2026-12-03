import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SDK_INFLIGHT_DIR } from "../services/sdk/inflight.js";

export async function writeInflightOwnerHeartbeat(dataDir: string, owner: string): Promise<string> {
  const ownersDir = join(dataDir, SDK_INFLIGHT_DIR, "owners");
  await mkdir(ownersDir, { recursive: true });
  const heartbeatFile = join(ownersDir, owner);
  await writeFile(heartbeatFile, String(Date.now()), "utf8");
  return heartbeatFile;
}
