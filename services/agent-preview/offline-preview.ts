interface OfflinePreviewInput {
  message: string;
  displayName?: string;
  welcomeMessage?: string;
  suggestedPrompts?: readonly string[];
  faq?: ReadonlyArray<{ question: string; answer: string }>;
}

function normalize(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[’']/gu, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Rule-based local preview. Reads only the supplied agent's saved text. */
export function offlineReply(input: OfflinePreviewInput): string {
  const question = normalize(input.message);
  const name = input.displayName?.trim() || "your support assistant";

  if (/^(hi|hello|hey|good morning|good afternoon|good evening)( there)?$/.test(question)) {
    return input.welcomeMessage?.trim() || `Hello! I’m ${name}. How can I help?`;
  }
  if (/\b(my|our) (account balance|balance|bill|billing details|usage|payment|transaction)\b|\b(pay|charge|refund|transfer) (my|me|the)\b/.test(question)) {
    return "I can’t access account records, check a balance, or process a payment in the local preview. Please use your provider’s official support channel for that.";
  }

  const faq = input.faq?.find((entry) =>
    question && typeof entry?.question === "string" && typeof entry.answer === "string"
    && entry.answer.trim() && normalize(entry.question) === question);
  if (faq) return faq.answer.trim();

  if (/^(help|what can you do|how can you help( me)?|what can i ask|who are you)$/.test(question)) {
    const prompts = (input.suggestedPrompts || []).filter(p => typeof p === "string" && p.trim()).slice(0, 5);
    const suggestions = prompts.length ? ` Your agent’s suggested questions: ${prompts.join(" · ")}` : "";
    return `I’m ${name}. I can answer saved FAQ questions and explain how to restart a router.${suggestions}`;
  }
  if (/\b(reboot|restart|power cycle)\b/.test(question) && /\b(router|modem)\b/.test(question)) {
    return "General router advice: disconnect the power, wait 30 seconds, reconnect it, and give the lights a few minutes to settle. Do not press the factory-reset button. If the connection still fails, contact your provider.";
  }
  return "I don’t have a saved answer to that question in this agent’s local preview. Try “What can you do?” or contact the company for details.";
}
