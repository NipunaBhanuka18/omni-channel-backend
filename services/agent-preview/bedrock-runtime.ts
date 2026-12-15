import type { AgentPreviewRuntime } from "../../server";

export class PreviewRuntimeError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "PreviewRuntimeError";
  }
}

function providerError(status: number): PreviewRuntimeError {
  switch (status) {
    case 401:
    case 403:
      return new PreviewRuntimeError(503, "Bedrock denied access. Check the backend's Bedrock API key and its permission to invoke this model in the configured region.");
    case 400:
    case 404:
      return new PreviewRuntimeError(422, "Bedrock could not run this configuration. Check the saved model or inference profile ID, Converse support, and region.");
    case 408:
    case 504:
      return new PreviewRuntimeError(504, "The Bedrock preview timed out. Try again.");
    case 429:
      return new PreviewRuntimeError(429, "Bedrock's request limit was reached. Wait before retrying or check the account quota.");
    default:
      return new PreviewRuntimeError(502, "Bedrock could not complete this preview. Try again or check the service status.");
  }
}

// Limit both generated tokens and transport bytes. Do not echo upstream bodies:
// service errors can contain the input prompt and account-specific details.
async function readReply(response: Response): Promise<string> {
  const invalid = () => new PreviewRuntimeError(502, "Bedrock returned no usable text reply.");
  const reader = response.body?.getReader();
  if (!reader) throw invalid();
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 64 * 1024) {
        await reader.cancel();
        throw invalid();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  let result;
  try {
    result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw invalid();
  }
  const message = result?.output?.message;
  if (message?.role !== "assistant" || !Array.isArray(message.content)) throw invalid();
  const reply = message.content.map((block: { text?: unknown } | null) =>
    typeof block?.text === "string" ? block.text : "").filter(Boolean).join("\n").trim();
  if (!reply) throw invalid();
  return reply;
}

export function createBedrockPreviewRuntime(
  env: NodeJS.ProcessEnv = process.env,
  transport: typeof fetch = fetch,
): AgentPreviewRuntime | undefined {
  const key = env.AWS_BEARER_TOKEN_BEDROCK?.trim();
  if (!key) return undefined;
  const region = (env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1").trim();
  return {
    async respond({ modelId, systemPrompt, message }) {
      if (!/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(region) || region.length > 32) {
        throw new PreviewRuntimeError(503, "Set AWS_REGION on the backend to the Bedrock region for this model.");
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,2047}$/.test(modelId)) {
        throw new PreviewRuntimeError(422, "The saved agent needs a valid Bedrock model or inference profile ID.");
      }
      const domain = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
      const endpoint = `https://bedrock-runtime.${region}.${domain}/model/${encodeURIComponent(modelId)}/converse`;
      const signal = AbortSignal.timeout(30000);
      try {
        const response = await transport(endpoint, {
          method: "POST",
          redirect: "error",
          signal,
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            messages: [{ role: "user", content: [{ text: message }] }],
            ...(systemPrompt.trim() ? { system: [{ text: systemPrompt }] } : {}),
            inferenceConfig: { maxTokens: 512 },
          }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw providerError(response.status);
        }
        return await readReply(response);
      } catch (error) {
        if (error instanceof PreviewRuntimeError) throw error;
        if (signal.aborted || (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name))) {
          throw providerError(504);
        }
        throw new PreviewRuntimeError(502, "Could not reach Amazon Bedrock. Check the backend connection and AWS region, then try again.");
      }
    },
  };
}
