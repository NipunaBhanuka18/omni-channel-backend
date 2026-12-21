import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class ToolError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

type Field = { name: string; label: string; type: "text" | "email" | "tel" | "number" | "textarea"; required: boolean };
type ToolConfig =
  | { type: "knowledge"; content: string }
  | { type: "website"; url: string; content: string }
  | { type: "form"; formSchema: { title: string; fields: Field[] } }
  | { type: "api"; endpoint: string; secretId: string; inputSchema: string }
  | { type: "mcp"; gatewayUrl: string; targetToolName: string; inputSchema: string };

export type AgentTool = ToolConfig & {
  toolId: string;
  updatedAt: string;
  name: string;
  displayName: string;
  enabled: boolean;
  triggers: string[];
  description: string;
};

interface Submission {
  toolId: string;
  agentId: string;
  preview: boolean;
  requestId: string;
  id: string;
  values: Record<string, string>;
  createdAt: string;
}
interface Library {
  tools: AgentTool[];
  responses: Submission[];
}

function text(value: unknown, label: string, max: number, required = true) {
  const cleaned = typeof value === "string" ? value.trim() : "";
  if ((required && !cleaned) || cleaned.length > max) {
    throw new ToolError(label + " must have " + (required ? "1" : "0") + " to " + max + " characters.");
  }
  return cleaned;
}

function identifier(value: unknown) {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(value) || value === "constructor") {
    throw new ToolError("Use a lowercase identifier starting with a letter, with only letters, digits and underscores.");
  }
  return value;
}

function httpsUrl(value: unknown) {
  const raw = text(value, "URL", 2048);
  if (!URL.canParse(raw)) throw new ToolError("Enter a valid HTTPS address.");
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new ToolError("Use an HTTPS address without embedded credentials.");
  }
  return url.href;
}

function config(input: Record<string, any>): ToolConfig {
  switch (input.type) {
    case "knowledge":
      return { type: "knowledge", content: text(input.content, "Knowledge text", 30000) };
    case "website":
      return { type: "website", url: httpsUrl(input.url), content: text(input.content, "Website text", 30000) };
    case "form": {
      const schema = input.formSchema;
      if (!Array.isArray(schema?.fields) || !schema.fields.length || schema.fields.length > 12) {
        throw new ToolError("Add between 1 and 12 form fields.");
      }
      const names = new Set<string>();
      const fields = schema.fields.map((field: Field) => {
        const name = identifier(field?.name);
        if (names.has(name)) throw new ToolError("Field identifiers must be unique.");
        names.add(name);
        if (!["text", "email", "tel", "number", "textarea"].includes(field.type) || typeof field.required !== "boolean") {
          throw new ToolError("Invalid field type or required flag.");
        }
        return { name, label: text(field.label, "Field label", 100), type: field.type, required: field.required };
      });
      return { type: "form", formSchema: { title: text(schema.title, "Form title", 100), fields } };
    }
    case "api":
    case "mcp": {
      const inputSchema = text(input.inputSchema, "Input schema", 8000, false);
      if (inputSchema) {
        try {
          const parsed = JSON.parse(inputSchema);
          if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error();
        } catch {
          throw new ToolError("Input schema must be a JSON object.");
        }
      }
      return input.type === "api"
        ? { type: "api", endpoint: httpsUrl(input.endpoint), secretId: text(input.secretId, "Secret ID", 160, false), inputSchema }
        : { type: "mcp", gatewayUrl: httpsUrl(input.gatewayUrl), targetToolName: text(input.targetToolName, "Target tool name", 160), inputSchema };
    }
    default:
      throw new ToolError("Choose a supported tool type.");
  }
}

function currentTool(library: Library, id: string, updatedAt: unknown) {
  const tool = library.tools.find(item => item.toolId === id);
  if (!tool) throw new ToolError("Tool not found.", 404);
  if (tool.updatedAt !== updatedAt) throw new ToolError("This tool changed. Refresh and try again.", 409);
  return tool;
}

function formValues(fields: Field[], input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => !fields.some(field => field.name === key))) {
    throw new ToolError("Invalid form fields.");
  }
  const values: Record<string, string> = {};
  for (const field of fields) {
    const raw = (input as Record<string, unknown>)[field.name];
    if (raw !== undefined && typeof raw !== "string") throw new ToolError("Invalid value for " + field.label);
    const value = text(raw, field.label, field.type === "textarea" ? 2000 : 250, field.required);
    if (!value) continue;
    if ((field.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) ||
        (field.type === "number" && !Number.isFinite(Number(value))) ||
        (field.type === "tel" && !/^(?=.*\d)[+\d ().-]{3,40}$/.test(value))) {
      throw new ToolError("Please check " + field.label + ".");
    }
    values[field.name] = value;
  }
  if (!Object.keys(values).length) throw new ToolError("Fill in at least one field.");
  return values;
}

export function isRunnable(tool: AgentTool) {
  return tool.type === "website" || tool.type === "knowledge" || tool.type === "form";
}

// Single-process local store, like the live console. Never place company data in the browser cache.
export class ToolLibrary {
  private readonly directory: string;
  constructor(directory: string) {
    this.directory = directory;
  }

  private file(tenant: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(tenant)) throw new ToolError("Invalid company.", 403);
    return join(this.directory, "company-" + tenant + ".json");
  }

  private read(tenant: string): Library {
    try {
      const data = JSON.parse(readFileSync(this.file(tenant), "utf8"));
      if (!Array.isArray(data.tools) || !Array.isArray(data.responses)) throw new Error("Invalid tool storage.");
      return data;
    } catch (error: any) {
      if (error.code === "ENOENT") return { tools: [], responses: [] };
      throw error;
    }
  }

  private write(tenant: string, library: Library) {
    const file = this.file(tenant);
    mkdirSync(this.directory, { recursive: true });
    const temp = file + ".tmp-" + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(library), { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* Nothing was written. */ }
      throw error;
    }
  }

  list(tenant: string) {
    return this.read(tenant).tools;
  }

  save(tenant: string, input: Record<string, any>, id?: string) {
    const library = this.read(tenant);
    const prior = id ? currentTool(library, id, input.updatedAt) : undefined;
    if (prior && prior.type !== input.type) throw new ToolError("Tool type cannot be changed.");
    const name = identifier(input.name);
    if (library.tools.some(item => item.name === name && item.toolId !== id)) throw new ToolError("Tool identifier already exists.", 409);
    if (!Array.isArray(input.triggers) || input.triggers.length > 12 || typeof input.enabled !== "boolean") {
      throw new ToolError("Provide an enabled flag and up to 12 trigger phrases.");
    }
    const item: AgentTool = {
      ...config(input),
      toolId: prior?.toolId || "resource-" + randomUUID(),
      name,
      displayName: text(input.displayName, "Display name", 100),
      description: text(input.description, "Description", 500, false),
      triggers: input.triggers.map((trigger: unknown) => text(trigger, "Trigger phrase", 160)),
      enabled: input.enabled,
      updatedAt: new Date(Math.max(Date.now(), prior ? Date.parse(prior.updatedAt) + 1 : 0)).toISOString(),
    };
    if (prior) library.tools[library.tools.indexOf(prior)] = item;
    else library.tools.unshift(item);
    this.write(tenant, library);
    return item;
  }

  remove(tenant: string, id: string, updatedAt: unknown) {
    const library = this.read(tenant);
    currentTool(library, id, updatedAt);
    library.tools = library.tools.filter(tool => tool.toolId !== id);
    library.responses = library.responses.filter(item => item.toolId !== id);
    this.write(tenant, library);
  }

  responses(tenant: string, toolId: string) {
    return this.read(tenant).responses.filter(item => item.toolId === toolId)
      .map(({ id, agentId, createdAt, values, preview }) => ({ id, agentId, createdAt, values, preview }));
  }

  submit(tenant: string, agent: Record<string, any>, input: Record<string, any>, preview: boolean) {
    const library = this.read(tenant);
    const form = currentTool(library, input.toolId, input.updatedAt);
    if (form.type !== "form" || !form.enabled || !Array.isArray(agent.toolIds) || !agent.toolIds.includes(form.toolId)) {
      throw new ToolError("This form is not available for this agent.", 404);
    }
    const requestId = input.submissionId;
    if (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{12,100}$/.test(requestId)) throw new ToolError("Invalid submission ID.");
    const values = formValues(form.formSchema.fields, input.values);
    const prior = library.responses.find(row => row.requestId === requestId && row.toolId === form.toolId &&
      row.agentId === agent.agentId && row.preview === preview);
    if (prior) {
      if (JSON.stringify(prior.values) !== JSON.stringify(values)) throw new ToolError("This submission ID is already in use.", 409);
      return prior.id;
    }
    const id = "response-" + randomUUID();
    library.responses.unshift({ id, requestId, agentId: agent.agentId, toolId: form.toolId, createdAt: new Date().toISOString(), values, preview });
    this.write(tenant, library);
    return id;
  }
}

export function connectedTools(tools: AgentTool[], ids: unknown) {
  if (!Array.isArray(ids)) return [];
  return tools.filter(tool => tool.enabled && isRunnable(tool) && ids.includes(tool.toolId));
}

export function toolSummaries(tools: AgentTool[]) {
  return tools.map(({ toolId, type, displayName, triggers }) => ({ toolId, type, displayName, triggers }));
}

export function validateSelection(tools: AgentTool[], ids: unknown, previous: string[] = []): asserts ids is string[] {
  if (!Array.isArray(ids) || ids.length > 25 || new Set(ids).size !== ids.length) {
    throw new ToolError("Choose up to 25 different tools.");
  }
  for (const id of ids) {
    const tool = tools.find(item => item.toolId === id);
    if (!tool || !isRunnable(tool) || (!tool.enabled && !previous.includes(id))) {
      throw new ToolError("A selected tool is unavailable. Refresh the list and select again.");
    }
  }
}
