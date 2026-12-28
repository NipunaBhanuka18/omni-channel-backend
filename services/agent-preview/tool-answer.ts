import { ToolError, type AgentTool } from "./tool-library";

function normalize(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

const stop = new Set("the and are how what where when which who can could would should you your does tell give please need want have more about this that from with open it our for get what s".split(" "));

function keywords(value: string) {
  const words = normalize(value).split(" ").filter(word => word.length > 1 && !stop.has(word));
  return new Set(words.map(word => word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word));
}

// Return a passage from the saved text, not instructions for a model or a network request.
function findPassage(text: string, terms: Set<string>) {
  const passages = text.split(/\n+|(?<=[.!?])\s+/u).flatMap(line => line.trim().match(/.{1,650}(?:\s|$)|.{1,650}/gu) || []);
  let best = { score: 0, text: "" };
  for (let index = 0; index < passages.length; index++) {
    const passage = passages[index].trim();
    const words = keywords(passage);
    let matches = 0;
    for (const term of terms) if (words.has(term)) matches++;
    if (!matches || matches < Math.min(2, Math.ceil(terms.size / 2))) continue;
    const score = matches / terms.size + matches / (words.size + 1) * 0.1;
    if (score <= best.score) continue;
    const nextLine = passages[index + 1];
    const includeNext = nextLine && (passage.endsWith("?") || passage.endsWith(":") || passage.length < 40);
    best = { score, text: includeNext ? passage + "\n" + nextLine.trim() : passage };
  }
  return best;
}

export function answerFromTools(tools: AgentTool[], message: string, requested?: unknown) {
  if (requested !== undefined && !tools.some(tool => tool.toolId === requested)) {
    throw new ToolError("This tool is no longer available. Refresh the chat.", 409);
  }
  const question = " " + normalize(message) + " ";
  const terms = keywords(message);
  let bestScore = 0;
  let best: { reply: string; source: { displayName: string; url?: string }; form?: object } | undefined;
  for (const tool of tools) {
    if (requested !== undefined && requested !== tool.toolId) continue;
    const trigger = [tool.displayName, tool.name, ...tool.triggers].map(normalize)
      .filter(phrase => phrase && question.includes(" " + phrase + " ")).sort((a, b) => b.length - a.length)[0];
    const weight = requested || trigger ? 2 + (trigger?.length || 0) / 200 : 0;
    const source = { displayName: tool.displayName, ...(tool.type === "website" ? { url: tool.url } : {}) };
    if (tool.type === "form" && weight > bestScore) {
      best = {
        reply: tool.description || "Please complete this form.",
        source,
        form: { toolId: tool.toolId, updatedAt: tool.updatedAt, ...tool.formSchema },
      };
      bestScore = weight;
    }
    if (tool.type === "knowledge" || tool.type === "website") {
      const passage = findPassage(tool.content, terms);
      const score = weight + passage.score;
      if (score <= bestScore) continue;
      best = { reply: passage.text || tool.content.slice(0, 650), source };
      bestScore = score;
    }
  }
  return best;
}
