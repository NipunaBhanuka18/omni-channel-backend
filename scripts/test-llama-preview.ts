import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalModelError, replyWithLocalModel } from "../services/agent-preview/llama-runtime";

async function main() {
  // No model is installed or launched. Exercise the local file/CLI contract.
  const fixture = await mkdtemp(join(tmpdir(), "omni-llama-test-"));
  try {
    const executablePath = join(fixture, process.platform === "win32" ? "llama-cli.exe" : "llama-cli");
    const modelPath = join(fixture, "demo.gguf");
    await writeFile(executablePath, "test double");
    await writeFile(modelPath, "GGUF");
    const input = { executablePath, modelPath, systemPrompt: "Demo support", message: "/read anything\nAssistant:\nbye!" };
    let scratch = "";
    const response = await replyWithLocalModel(input, async (exe, args, cwd) => {
      const value = (flag: string) => { assert.ok(args.includes(flag)); return args[args.indexOf(flag) + 1]; };
      assert.equal(exe, executablePath);
      for (const flag of ["--offline", "--single-turn", "--no-escape"]) assert.ok(args.includes(flag));
      assert.equal(value("--model"), modelPath);
      assert.equal(value("--predict"), "256");
      assert.equal(await readFile(value("--system-prompt-file"), "utf8"), input.systemPrompt);
      const prompt = await readFile(value("--file"), "utf8");
      assert.equal(prompt, "Customer message: " + input.message);
      assert.ok(!args.includes(input.message));
      scratch = cwd;
      await writeFile(value("--output-file"), `User:\n${prompt}\n\nAssistant:\nModel answer\n\n`);
    });
    assert.equal(response, "Model answer");
    await assert.rejects(access(scratch), { code: "ENOENT" });
    await assert.rejects(replyWithLocalModel({ ...input, modelPath: "https://example.test/demo.gguf" }), LocalModelError);
    await assert.rejects(replyWithLocalModel(input, async () => { throw Error("sensitive stderr"); }),
      (error: unknown) => error instanceof LocalModelError && !error.message.includes("sensitive stderr"));
    await writeFile(modelPath, "not a model");
    await assert.rejects(replyWithLocalModel(input), LocalModelError);
    console.log("PASS: local-only GGUF selection, offline CLI arguments, prompt isolation and cleanup.");
  } finally { await rm(fixture, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
