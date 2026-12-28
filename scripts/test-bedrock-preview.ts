import assert from "node:assert/strict";
import { createBedrockPreviewRuntime, PreviewRuntimeError } from "../services/agent-preview/bedrock-runtime";

const env = { AWS_BEARER_TOKEN_BEDROCK: "dummy-test-key", AWS_REGION: "us-east-1" };
const input = {
  tenantId: "private-tenant", agentId: "agent-private",
  modelId: "amazon.nova-lite-v1:0", systemPrompt: "Assist with routers.", message: "Hello",
};
const answer = () => Response.json({ output: { message: {
  role: "assistant", content: [{ text: "Hello!" }, { text: "How can I help?" }],
} } });

async function main() {
  assert.equal(createBedrockPreviewRuntime({}), undefined);
  assert.equal(createBedrockPreviewRuntime({ AWS_BEARER_TOKEN_BEDROCK: "  " }), undefined);
  let calls = 0;
  const client = createBedrockPreviewRuntime(env, async (url, request) => {
    calls++;
    assert.equal(url, "https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-lite-v1%3A0/converse");
    assert.equal(request?.method, "POST");
    assert.equal(request.redirect, "error");
    assert.equal(new Headers(request.headers).get("authorization"), "Bearer dummy-test-key");
    assert.deepEqual(JSON.parse(String(request.body)), {
      messages: [{ role: "user", content: [{ text: input.message }] }],
      system: [{ text: input.systemPrompt }], inferenceConfig: { maxTokens: 512 },
    });
    return answer();
  })!;
  assert.equal(await client.respond(input), "Hello!\nHow can I help?");
  assert.equal(calls, 1);
  const failure = (status: number) => (error: unknown) => error instanceof PreviewRuntimeError
    && error.status === status && !error.message.includes("private-provider-diagnostic")
    && !error.message.includes("dummy-test-key");
  for (const [upstream, expected] of [[403, 503], [400, 422], [404, 422], [429, 429], [500, 502]]) {
    const runtime = createBedrockPreviewRuntime(env, async () => new Response("private-provider-diagnostic", { status: upstream }))!;
    await assert.rejects(runtime.respond(input), failure(expected));
  }
  const bad = createBedrockPreviewRuntime(env, async () => Response.json({ output: {} }))!;
  await assert.rejects(bad.respond(input), failure(502));
  const oversized = createBedrockPreviewRuntime(env, async () => new Response("x".repeat(65537)))!;
  await assert.rejects(oversized.respond(input), failure(502));
  const timedOut = createBedrockPreviewRuntime(env, async () => { throw Object.assign(new Error(), { name: "TimeoutError" }); })!;
  await assert.rejects(timedOut.respond(input), failure(504));
  const disconnected = createBedrockPreviewRuntime(env, async () => { throw new Error("private-provider-diagnostic"); })!;
  await assert.rejects(disconnected.respond(input), failure(502));
  const unexpected: typeof fetch = async () => { throw new Error("Unexpected request"); };
  const invalid = createBedrockPreviewRuntime({ ...env, AWS_REGION: "us-east-1.invalid/test" }, unexpected)!;
  await assert.rejects(invalid.respond(input), failure(503));
  await assert.rejects(createBedrockPreviewRuntime(env, unexpected)!.respond({ ...input, modelId: "../test" }), failure(422));
  console.log("PASS: Bedrock preview configuration, request, reply, limits and failure handling (mock HTTP only)");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
