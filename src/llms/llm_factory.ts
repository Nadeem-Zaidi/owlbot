import dotenv from "dotenv";
import path from "node:path";

dotenv.config({ path: path.resolve(__dirname, "../../.env") });

import { ILLM } from "../interfaces/illm";
import { LLMConfig } from "../types/lmconfig";
import { OpenAIProvider } from "./openai_provider";
import { AnthropicProvider } from "./anthropic_provider";
import { OpenAICompatibleProvider } from "./openai_compatible_provider";
import { MessageService } from "../service/message_service";
import { LLMTool } from "../tools/tool_registry";
import { IFileStore } from "../interfaces/ifilestore";

export type LLMProvider = "openai" | "anthropic" | "deepseek" | "gemini" | "ollama" | "gemma";

// Names shown in the model picker, agent editor and usage reports.
export const PROVIDER_LABELS: Record<string, string> = {
    openai: "ChatGPT",
    anthropic: "Claude",
    deepseek: "DeepSeek",
    gemini: "Gemini",
};

// Providers reached through their OpenAI-compatible endpoints (one adapter,
// OpenAICompatibleProvider). Model lists are defaults; override with
// <NAME>_MODEL / <NAME>_MODELS in .env as providers release new models.
const COMPATIBLE: Partial<Record<LLMProvider, { keyEnv: string; baseUrl: string; model: string; models: string }>> = {
    deepseek: {
        keyEnv: "DEEPSEEK_API_KEY",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-flash",
        models: "deepseek-flash,deepseek-v4-pro",
    },
    gemini: {
        keyEnv: "GEMINI_API_KEY",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        model: "gemini-3.8-flash",
        models: "gemini-3.8-flash,gemini-4-argon,gemini-3.5-flash-lite",
    },
};

interface LLMContext {
    userId: string;   // NEW — was userid/sessionid, now matches chatStream's casing elsewhere
    sessionId: string;
}

// NEW — named options instead of 5 positional params. The bug you hit
// (toolRegistry silently dropped in one branch, stuffed into the wrong
// object in the other) is exactly the failure mode positional args of
// similar shape invite — this makes both mistakes a compile error instead
// of a silent no-op.
interface CreateOptions {
    provider: LLMProvider;
    config: LLMConfig;
    messageService: MessageService;
    toolRegistry: LLMTool;
    context?: LLMContext;
    // Optional — lets OpenAIProvider mirror code-interpreter-generated
    // files to S3 so chat history stays viewable after OpenAI's container
    // recycles. Omit it and that mirroring is just silently skipped.
    fileStore?: IFileStore;
}

export class LLMFactory {
    static create({
        provider,
        config,
        messageService,
        toolRegistry,
        context = { userId: "", sessionId: "" }, // still unused below — fine as a forward-looking default, drop it if you don't need it soon
        fileStore,
    }: CreateOptions): ILLM {
        switch (provider) {
            case "openai": {
                const apiKey = process.env.OPENAI_API_KEY;
                if (!apiKey) {
                    // NEW — fails here with a clear message instead of
                    // deep inside the OpenAI SDK on the first real request
                    throw new Error("OPENAI_API_KEY is not set");
                }
                return new OpenAIProvider(apiKey, config, messageService, toolRegistry, fileStore);
            }
            case "anthropic": {
                const apiKey = process.env.ANTHROPIC_API_KEY;
                if (!apiKey) {
                    throw new Error("ANTHROPIC_API_KEY is not set");
                }
                return new AnthropicProvider(apiKey, config, messageService, toolRegistry);
            }
            case "deepseek":
            case "gemini": {
                const spec = COMPATIBLE[provider]!;
                const apiKey = process.env[spec.keyEnv];
                if (!apiKey) throw new Error(`${spec.keyEnv} is not set`);
                const baseUrl = process.env[`${provider.toUpperCase()}_BASE_URL`] || spec.baseUrl;
                return new OpenAICompatibleProvider(apiKey, baseUrl, config, messageService, toolRegistry, provider);
            }
            case "gemma":
            case "ollama":
                throw new Error(`Provider "${provider}" is not yet implemented`);

            default:
                throw new Error(`Unknown LLM provider: ${provider}`);
        }
    }

    static createFromEnv(messageService: MessageService, toolRegistry: LLMTool, fileStore?: IFileStore): ILLM {
        const useLocalLLM = process.env.USE_LOCAL_LLM === "true";
        const temperature = process.env.LLM_TEMPERATURE
            ? parseFloat(process.env.LLM_TEMPERATURE)
            : 0.7;
        const maxTokens = process.env.LLM_MAX_TOKENS
            ? parseInt(process.env.LLM_MAX_TOKENS, 10)
            : 4096;

        if (useLocalLLM) {
            return LLMFactory.create({
                provider: "gemma",
                config: {
                    model: process.env.OLLAMA_MODEL || "gemma:1b",
                    temperature,
                    maxTokens,
                },
                messageService,
                toolRegistry, // NEW — was missing entirely, causing a compile error
            });
        }

        const provider = (process.env.LLM_PROVIDER || "openai") as LLMProvider;
        return LLMFactory.create({
            provider,
            config: LLMFactory.configFromEnv(provider),
            messageService,
            toolRegistry,
            fileStore,
        });
    }

    // Builds every cloud provider whose API key is set, so the user can pick
    // one per chat. The default (LLM_PROVIDER, falling back to whichever is
    // available) is what a request gets when it doesn't name a provider.
    static createAllFromEnv(messageService: MessageService, toolRegistry: LLMTool, fileStore?: IFileStore): { providers: Map<LLMProvider, ILLM>; defaultProvider: LLMProvider } {
        const providers = new Map<LLMProvider, ILLM>();
        const keys: Partial<Record<LLMProvider, string | undefined>> = {
            openai: process.env.OPENAI_API_KEY,
            anthropic: process.env.ANTHROPIC_API_KEY,
            deepseek: process.env.DEEPSEEK_API_KEY,
            gemini: process.env.GEMINI_API_KEY,
        };

        for (const [provider, key] of Object.entries(keys) as [LLMProvider, string | undefined][]) {
            if (!key) continue;
            providers.set(provider, LLMFactory.create({
                provider,
                config: LLMFactory.configFromEnv(provider),
                messageService,
                toolRegistry,
                fileStore,
            }));
        }

        if (!providers.size) {
            throw new Error("No LLM provider configured — set at least one of OPENAI_API_KEY, ANTHROPIC_API_KEY, DEEPSEEK_API_KEY, GEMINI_API_KEY");
        }

        const preferred = process.env.LLM_PROVIDER as LLMProvider | undefined;
        const defaultProvider = preferred && providers.has(preferred) ? preferred : providers.keys().next().value!;
        return { providers, defaultProvider };
    }

    private static configFromEnv(provider: LLMProvider): LLMConfig {
        const temperature = process.env.LLM_TEMPERATURE
            ? parseFloat(process.env.LLM_TEMPERATURE)
            : 0.7;

        if (provider === "anthropic") {
            const model = process.env.ANTHROPIC_MODEL || "claude-opus-5-5";
            return {
                model,
                models: LLMFactory.modelList(model, process.env.ANTHROPIC_MODELS ?? "claude-opus-5-5,claude-sonnet-5-5,claude-haiku-4-5"),
                // Not sent to Claude — current Claude models reject sampling params.
                temperature,
                // Streaming, so a generous cap is safe; 4096 truncates long answers.
                maxTokens: process.env.ANTHROPIC_MAX_TOKENS
                    ? parseInt(process.env.ANTHROPIC_MAX_TOKENS, 10)
                    : 64000,
            };
        }

        const compatible = COMPATIBLE[provider];
        if (compatible) {
            const prefix = provider.toUpperCase();
            const model = process.env[`${prefix}_MODEL`] || compatible.model;
            return {
                model,
                models: LLMFactory.modelList(model, process.env[`${prefix}_MODELS`] ?? compatible.models),
                temperature,
                // Thinking models (deepseek-flash, Gemini) spend part of this
                // on reasoning before the answer; 8k was often all used up
                // thinking, leaving no reply.
                maxTokens: process.env[`${prefix}_MAX_TOKENS`]
                    ? parseInt(process.env[`${prefix}_MAX_TOKENS`]!, 10)
                    : 32768,
            };
        }

        const model = process.env.OPENAI_MODEL || "gpt-4o-mini";
        return {
            model,
            models: LLMFactory.modelList(model, process.env.OPENAI_MODELS ?? ""),
            temperature,
            // Long enough for a full document/report in one answer (gpt-4o and
            // gpt-4o-mini allow 16,384 output tokens).
            maxTokens: process.env.LLM_MAX_TOKENS
                ? parseInt(process.env.LLM_MAX_TOKENS, 10)
                : 16384,
        };
    }

    // Comma-separated env list → de-duplicated array with the default model first.
    private static modelList(defaultModel: string, csv: string): string[] {
        const listed = csv.split(",").map((m) => m.trim()).filter(Boolean);
        return [...new Set([defaultModel, ...listed])];
    }
}