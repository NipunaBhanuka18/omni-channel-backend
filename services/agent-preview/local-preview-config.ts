import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { createBedrockPreviewRuntime, PreviewRuntimeError } from "./bedrock-runtime";

// The admin preview re-reads just these settings, so adding or rotating the
// Bedrock key doesn't restart the API or invalidate the administrator's login.
export async function loadLocalPreviewRuntime(
  configPath = resolve(".env.bedrock.local"),
  env: NodeJS.ProcessEnv = process.env,
  transport: typeof fetch = fetch,
) {
  let local: NodeJS.ProcessEnv = {};
  try {
    local = parseEnv(await readFile(configPath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new PreviewRuntimeError(503, "Could not read the backend's Bedrock preview settings.");
    }
  }
  return createBedrockPreviewRuntime({
    AWS_BEARER_TOKEN_BEDROCK: env.AWS_BEARER_TOKEN_BEDROCK || local.AWS_BEARER_TOKEN_BEDROCK,
    AWS_REGION: env.AWS_REGION || env.AWS_DEFAULT_REGION || local.AWS_REGION || local.AWS_DEFAULT_REGION,
  }, transport);
}
