import fs from "fs";
import os from "os";
import path from "path";
import OpenAI from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import type {
  BenchmarkStep,
  ChatUsage,
  LlmClient,
  ToolCall,
} from "../runner.js";

/**
 * The correctness test runs on exactly one model: DeepSeek V4.1 Flash served
 * by OpenCode Go. No other model is used for the agent layer.
 */
export const TEST_MODEL =
  process.env.NEXIQ_BENCH_MODEL ?? "deepseek-v4.1-flash";
export const TEST_MODEL_DISPLAY =
  process.env.NEXIQ_BENCH_MODEL ??
  "DeepSeek V4.1 Flash (OpenCode Go)";
export const OPENCODE_GO_BASE_URL =
  process.env.OPENCODE_GO_BASE_URL ?? "http://127.0.0.1:17321/v1";

const AUTH_PATH = path.join(
  os.homedir(),
  ".local/share/opencode/auth.json",
);

function readApiKey(): string {
  const fromEnv = process.env.OPENCODE_GO_API_KEY;
  if (fromEnv) return fromEnv;
  try {
    const raw = fs.readFileSync(AUTH_PATH, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const entry = parsed["opencode-go"] as Record<string, unknown> | undefined;
    const key = entry?.key;
    if (typeof key === "string" && key.length > 0) return key;
  } catch {
    // fall through to the error below
  }
  throw new Error(
    `Missing OpenCode Go API key. Set OPENCODE_GO_API_KEY or add an "opencode-go" entry to ${AUTH_PATH}.`,
  );
}

export class OpenCodeGoClient implements LlmClient {
  readonly name = TEST_MODEL;
  readonly displayName = TEST_MODEL_DISPLAY;
  private readonly client: OpenAI;

  constructor(private readonly sessionId: string) {
    this.client = new OpenAI({
      baseURL: OPENCODE_GO_BASE_URL,
      apiKey: readApiKey(),
      defaultHeaders: {
        "sleev-provider": "opencode-go",
        "sleev-harness": "opencode",
      },
      timeout: 120_000,
      maxRetries: 0,
    });
  }

  async chat(
    messages: BenchmarkStep[],
    tools: unknown[],
  ): Promise<{ content?: string; toolCalls?: ToolCall[]; usage?: ChatUsage }> {
    const formattedMessages: ChatCompletionMessageParam[] = messages.map((m) => {
      if (m.role === "tool") {
        return {
          role: "tool",
          content: m.content || "",
          tool_call_id: m.toolCallId!,
        };
      }
      if (m.role === "assistant") {
        return {
          role: "assistant",
          content: m.content || null,
          tool_calls: m.toolCalls?.map((call) => ({
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments: JSON.stringify(call.arguments),
            },
          })),
        };
      }
      return { role: m.role, content: m.content || "" };
    }) as ChatCompletionMessageParam[];

    const body: ChatCompletionCreateParamsNonStreaming = {
      model: TEST_MODEL,
      temperature: 0,
      messages: formattedMessages,
      tools:
        tools.length > 0
          ? (tools as Array<Record<string, unknown>>).map((tool) => ({
              type: "function" as const,
              function: {
                name: tool.name as string,
                description: tool.description as string,
                parameters: (tool.inputSchema ?? {
                  type: "object",
                }) as Record<string, unknown>,
              },
            }))
          : undefined,
    };

    const response = await this.client.chat.completions.create(body, {
      headers: { "x-opencode-session": this.sessionId },
    });

    const message = response.choices[0]!.message;
    const toolCalls = message.tool_calls
      ?.filter((call) => call.type === "function")
      .map((call) => ({
        id: call.id,
        name: call.function.name,
        arguments: JSON.parse(call.function.arguments) as unknown,
      }));

    const rawUsage = response.usage;
    const usage: ChatUsage | undefined = rawUsage
      ? {
          promptTokens: rawUsage.prompt_tokens,
          completionTokens: rawUsage.completion_tokens,
          totalTokens:
            rawUsage.total_tokens ??
            rawUsage.prompt_tokens + rawUsage.completion_tokens,
        }
      : undefined;

    return {
      content: message.content || undefined,
      toolCalls,
      usage,
    };
  }
}
