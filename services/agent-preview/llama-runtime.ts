import { execFile } from "node:child_process";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

export class LocalModelError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "LocalModelError";
  }
}

interface LocalRequest {
  executablePath: string;
  modelPath: string;
  systemPrompt: string;
  message: string;
}

const execute = promisify(execFile);

async function runCli(executable: string, args: string[], cwd: string): Promise<void> {
  // Only pass the process basics. In particular, do not inherit API keys,
  // external llama endpoints, RPC backends or model download settings.
  const env: NodeJS.ProcessEnv = { PATH: dirname(executable), LLAMA_ARG_OFFLINE: "1" };
  for (const key of ["SystemRoot", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = execute(executable, args, {
    cwd, env, timeout: 90_000, killSignal: "SIGKILL",
    maxBuffer: 256 * 1024, shell: false, windowsHide: true,
  });
  child.child.stdin?.end();
  await child;
}

function localFile(path: string): boolean {
  return isAbsolute(path) && !/^[\\/]{2}/.test(path)
    && (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(path));
}

// The CLI is optional: no model lookup, download, or cloud fallback.
// The executable and model are operator settings, never taken from the request.
export async function replyWithLocalModel(
  { executablePath, modelPath, systemPrompt, message }: LocalRequest,
  run: typeof runCli = runCli,
): Promise<string> {
  if (!localFile(executablePath) || !/^llama-cli(?:\.exe)?$/i.test(basename(executablePath)) ||
      !localFile(modelPath) || !modelPath.toLowerCase().endsWith(".gguf")) {
    throw new LocalModelError(503, "Specify absolute local paths to llama-cli and an installed GGUF model.");
  }
  const unavailable = "The configured llama-cli or GGUF model is missing or unreadable.";
  let scratch: string | undefined;
  try {
    if (!(await stat(executablePath)).isFile() || !(await stat(modelPath)).isFile()) {
      throw new LocalModelError(503, unavailable);
    }
    const handle = await open(modelPath, "r");
    try {
      const magic = Buffer.alloc(4);
      await handle.read(magic, 0, 4, 0);
      if (magic.toString("ascii") !== "GGUF") throw new LocalModelError(503, unavailable);
    } finally { await handle.close(); }

    scratch = await mkdtemp(join(tmpdir(), "omni-local-preview-"));
    const promptFile = join(scratch, "message.txt");
    const systemFile = join(scratch, "system.txt");
    const outputFile = join(scratch, "reply.txt");
    // A leading fixed label also keeps slash-prefixed chat text out of the
    // CLI's interactive command interpreter (e.g. /read and /glob).
    const prompt = "Customer message: " + message.trim().replace(/\r\n?/g, "\n");
    await writeFile(promptFile, prompt, { mode: 0o600 });
    const args = [
      "--offline", "--model", modelPath, "--single-turn", "--no-escape", "--simple-io",
      "--reasoning", "off", "--predict", "256", "--ctx-size", "4096",
      "--file", promptFile, "--output-file", outputFile,
    ];
    if (systemPrompt.trim()) {
      await writeFile(systemFile, systemPrompt, { mode: 0o600 });
      args.push("--system-prompt-file", systemFile);
    }
    await run(executablePath, args, scratch);
    const invalid = "The local model did not return a usable reply. Check your llama.cpp version and chat model.";
    if ((await stat(outputFile)).size > 64 * 1024) throw new LocalModelError(502, invalid);
    const transcript = (await readFile(outputFile, "utf8")).replace(/\r\n/g, "\n");
    const prefix = `User:\n${prompt}\n\nAssistant:\n`;
    if (!transcript.startsWith(prefix)) throw new LocalModelError(502, invalid);
    const reply = transcript.slice(prefix.length).trim();
    if (!reply || reply.startsWith("[Start thinking]")) throw new LocalModelError(502, invalid);
    return reply;
  } catch (error) {
    if (error instanceof LocalModelError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !scratch) throw new LocalModelError(503, unavailable);
    throw new LocalModelError(503, "Local generation failed. Verify the llama.cpp installation, model and available memory, then retry.");
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
