import Anthropic from "@anthropic-ai/sdk";
import type { LlmProvider, RunConfig } from "@reform/shared";
import { requestScripted } from "./scriptedModel.ts";

/**
 * The jobs Reform gives to a model. With Claude each job has its own model:
 * a light one turns the goal into browser steps, a mid one diagnoses the
 * failure, and the strongest one takes over when a first fix didn't work.
 */
export type ModelTask = "plan" | "diagnose" | "escalate" | "edit";

export interface ModelRequest {
  task: ModelTask;
  system: string;
  user: string;
  schema: Record<string, unknown>;
}

type Effort = "low" | "medium" | "high";

const claudeTasks: Record<ModelTask, { envName: string; model: string; effort: Effort }> = {
  plan: { envName: "REFORM_PLAN_MODEL", model: "claude-haiku-5-5", effort: "medium" },
  diagnose: { envName: "REFORM_DIAGNOSE_MODEL", model: "claude-sonnet-5-6", effort: "medium" },
  escalate: { envName: "REFORM_ESCALATE_MODEL", model: "claude-opus-5-6", effort: "high" },
  edit: { envName: "REFORM_EDIT_MODEL", model: "claude-sonnet-5-6", effort: "medium" },
};

const chatProviders = {
  zai: {
    label: "z.ai",
    keyName: "ZAI_API_KEY",
    baseUrl: () => process.env.ZAI_API_BASE_URL ?? "https://api.z.ai/api/coding/paas/v4",
    defaultModel: "glm-4.7",
  },
  openrouter: {
    label: "OpenRouter",
    keyName: "OPENROUTER_API_KEY",
    baseUrl: () => "https://openrouter.ai/api/v1",
    defaultModel: "x-ai/grok-4.20-beta",
  },
} as const;

export function isLlmProvider(value: unknown): value is LlmProvider {
  return value === "anthropic" || value === "zai" || value === "openrouter" || value === "openai" || value === "scripted";
}

/** The provider the user chose, or else the one whose key is set. Claude is the default. */
export function detectProvider(env: NodeJS.ProcessEnv = process.env): LlmProvider {
  const chosen = env.REFORM_LLM_PROVIDER?.trim().toLowerCase();
  if (chosen) {
    if (!isLlmProvider(chosen)) {
      throw new Error(`REFORM_LLM_PROVIDER is "${chosen}". Use anthropic, zai, openrouter or openai.`);
    }
    return chosen;
  }
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return "anthropic";
  if (env.ZAI_API_KEY) return "zai";
  if (env.OPENROUTER_API_KEY) return "openrouter";
  if (env.OPENAI_API_KEY) return "openai";
  return "anthropic";
}

export function defaultModelFor(provider: LlmProvider, env: NodeJS.ProcessEnv = process.env) {
  if (env.REFORM_LLM_MODEL) return env.REFORM_LLM_MODEL;
  if (provider === "openrouter") return env.REFORM_OPENROUTER_MODEL ?? chatProviders.openrouter.defaultModel;
  if (provider === "zai") return chatProviders.zai.defaultModel;
  return "";
}

/** The model that a job goes to, for the page and the logs. */
export function describeModel(config: RunConfig, task: ModelTask) {
  if (config.llmProvider === "scripted") return "scripted reply";
  if (config.llmProvider === "anthropic") {
    return process.env[claudeTasks[task].envName] || config.model || claudeTasks[task].model;
  }
  return config.model;
}

function timeoutMs() {
  return Number(process.env.REFORM_LLM_TIMEOUT_MS ?? "180000");
}

async function requestClaude(config: RunConfig, request: ModelRequest) {
  const model = describeModel(config, request.task);
  const client = new Anthropic({ timeout: timeoutMs() });

  const send = () =>
    client.beta.messages
      .stream({
        model,
        max_tokens: 32000,
        system: request.system,
        messages: [{ role: "user", content: request.user }],
        output_config: {
          effort: claudeTasks[request.task].effort,
          format: { type: "json_schema", schema: request.schema },
        },
        // If a safety check declines the request, another Claude model answers it.
        // Haiku has no such fallback.
        ...(model.startsWith("claude-haiku")
          ? {}
          : { betas: ["server-side-fallback-2026-07-01" as const], fallbacks: "default" as const }),
      })
      .finalMessage();

  let message;
  try {
    message = await send();
    if (message.stop_reason === "schema_enforcement_failed") {
      message = await send();
    }
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) {
      throw new Error("Claude didn't accept the API key. Check ANTHROPIC_API_KEY.");
    }
    if (error instanceof Anthropic.NotFoundError) {
      throw new Error(`Claude has no model called "${model}" for this key.`);
    }
    if (error instanceof Anthropic.RateLimitError) {
      throw new Error("Claude's rate limit was reached. Wait a minute, then run again.");
    }
    if (error instanceof Anthropic.APIConnectionError) {
      throw new Error("Couldn't reach the Claude API. Check your connection.");
    }
    if (error instanceof Anthropic.APIError) {
      throw new Error(`Claude request failed (${error.status ?? "no status"}): ${error.message}`);
    }
    if (error instanceof Error && /auth|api.?key|credential/i.test(error.message)) {
      throw new Error("No Claude sign-in found. Set ANTHROPIC_API_KEY, then start Reform again.");
    }
    throw error;
  }

  if (message.stop_reason !== "end_turn") {
    throw new Error(`Claude stopped without a usable answer (${message.stop_reason}).`);
  }

  return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function extractOpenAIOutputText(payload: any) {
  if (typeof payload?.output_text === "string" && payload.output_text.length > 0) {
    return payload.output_text;
  }

  const textParts: string[] = [];
  const output = Array.isArray(payload?.output) ? payload.output : [];

  for (const item of output) {
    const content = Array.isArray(item?.content) ? item.content : [];
    for (const part of content) {
      if (typeof part?.text === "string") {
        textParts.push(part.text);
      }
    }
  }

  return textParts.join("\n");
}

function extractChatOutputText(payload: any) {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
  const content = choice?.message?.content;

  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("\n");
  }

  return "";
}

async function requestChatCompletion(provider: keyof typeof chatProviders, model: string, request: ModelRequest) {
  const settings = chatProviders[provider];
  const apiKey = process.env[settings.keyName];
  if (!apiKey) {
    throw new Error(`${settings.keyName} is not set.`);
  }

  const response = await fetch(`${settings.baseUrl().replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs()),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages: [
        { role: "system", content: withSchema(request) },
        { role: "user", content: request.user },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`${settings.label} request failed with ${response.status}: ${await response.text()}`);
  }
  return extractChatOutputText(await response.json());
}

async function requestOpenAI(model: string, request: ModelRequest) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not set.");
  }
  if (!model) {
    throw new Error("Set REFORM_LLM_MODEL to the OpenAI model you want to use.");
  }

  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs()),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, instructions: withSchema(request), input: request.user }),
  });

  if (!response.ok) {
    throw new Error(`OpenAI request failed with ${response.status}: ${await response.text()}`);
  }
  return extractOpenAIOutputText(await response.json());
}

/** Providers without structured output get the schema in the prompt instead. */
function withSchema(request: ModelRequest) {
  return `${request.system}\n\nJSON schema for the reply:\n${JSON.stringify(request.schema)}`;
}

/** Sends one job to the configured provider and returns the reply's text. */
export async function requestModelText(config: RunConfig, request: ModelRequest) {
  switch (config.llmProvider) {
    case "scripted":
      return await requestScripted(config, request.task, request.user);
    case "zai":
    case "openrouter":
      return await requestChatCompletion(config.llmProvider, config.model, request);
    case "openai":
      return await requestOpenAI(config.model, request);
    default:
      return await requestClaude(config, request);
  }
}
