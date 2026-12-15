import assert from "node:assert/strict";
import { offlineReply } from "../services/agent-preview/offline-preview";

const agent = {
  displayName: "Demo Support",
  welcomeMessage: "Welcome to the Demo workspace.",
  suggestedPrompts: ["What are your support hours?"],
  faq: [{ question: "What are your support hours?", answer: "Monday to Friday, 9–5." }],
};
const send = (message: string) => offlineReply({ ...agent, message });

assert.equal(send(" HELLO! "), agent.welcomeMessage);
assert.match(offlineReply({ displayName: "Second company", message: "Hi" }), /Second company/);
assert.equal(send("What are your  SUPPORT hours?!"), agent.faq[0].answer);
assert.match(send("What can you do?"), /What are your support hours/);
assert.match(send("How do I restart my router?"), /factory-reset/);
assert.match(send("Please pay my bill"), /can’t access account records/);
assert.match(send("What will my plan cost?"), /don’t have a saved answer/);
assert.match(offlineReply({ message: agent.faq[0].question }), /don’t have a saved answer/);
console.log("PASS: offline replies use this agent's saved text and don't invent answers for unsupported questions.");
