import { config } from "../config.js";

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  extra_content?: unknown;
}
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}
export interface ToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: object };
}
export interface Completion {
  content: string;
  toolCalls: ToolCall[];
  usage: { input: number; output: number };
}
export interface Model {
  name: string;
  complete(messages: ChatMessage[], tools: ToolSpec[], onText: (delta: string) => void): Promise<Completion>;
}

/** Any OpenAI-compatible chat completions API (Gemini, Groq, OpenRouter, ...), streamed. */
export function openAiCompatible(opts = config.llm): Model {
  return {
    name: opts.model,
    async complete(messages, tools, onText) {
      const body = JSON.stringify({
        model: opts.model, messages, tools, temperature: 0.1, stream: true,
        stream_options: { include_usage: true },
      });
      let response: Response;
      for (let attempt = 0; ; attempt++) {
        response = await fetch(`${opts.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.apiKey}` },
          body,
          signal: AbortSignal.timeout(60_000),
        });
        // Free tiers rate-limit aggressively; back off and retry.
        if ((response.status === 429 || response.status >= 500) && attempt < opts.maxRetries) {
          const wait = Number(response.headers.get("retry-after")) || 2 * (attempt + 1);
          await new Promise((r) => setTimeout(r, Math.min(wait, opts.maxRetries > 1 ? 60 : 5) * 1000));
          continue;
        }
        break;
      }
      if (!response.ok || !response.body)
        throw new Error(`LLM request failed (${response.status}): ${(await response.text()).slice(0, 300)}`);

      const result: Completion = { content: "", toolCalls: [], usage: { input: 0, output: 0 } };
      const calls = new Map<number, ToolCall>();
      let buffer = "";
      const processLine = (line: string) => {
        const data = line.startsWith("data:") ? line.slice(5).trim() : "";
        if (!data || data === "[DONE]") return;
        const event = JSON.parse(data);
        if (event.error) {
          const message = typeof event.error === "string" ? event.error : (event.error.message ?? "LLM stream error");
          throw new Error(message);
        }
        if (event.usage) result.usage = { input: event.usage.prompt_tokens ?? 0, output: event.usage.completion_tokens ?? 0 };
        const delta = event.choices?.[0]?.delta;
        if (delta?.content) {
          result.content += delta.content;
          onText(delta.content);
        }
        for (const tc of delta?.tool_calls ?? []) {
          const index = tc.index ?? calls.size;
          const call = calls.get(index) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
          call.id = tc.id || call.id || `call_${index}_${Date.now()}`;
          call.function.name += tc.function?.name ?? "";
          call.function.arguments += tc.function?.arguments ?? "";
          if (tc.extra_content) call.extra_content = tc.extra_content;
          calls.set(index, call);
        }
      };

      const decoder = new TextDecoder();
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop()!;
        for (const line of lines) processLine(line);
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        for (const line of buffer.split(/\r?\n/)) processLine(line);
      }
      result.toolCalls = [...calls.values()];
      return result;
    },
  };
}

/** Uses the primary model, and switches to the backup for the rest of the turn if it fails. */
export function withFallback(primary: Model, backup: Model): Model {
  let failed = false;
  return {
    get name() {
      return failed ? backup.name : primary.name;
    },
    async complete(messages, tools, onText) {
      if (!failed) {
        let emitted = false;
        try {
          return await primary.complete(messages, tools, (delta) => {
            emitted = true;
            onText(delta);
          });
        } catch (e) {
          console.error("LLM failed, using the built-in fallback:", (e as Error).message);
          failed = true;
          if (emitted) onText("\n\n");
        }
      }
      return backup.complete(messages, tools, onText);
    },
  };
}
