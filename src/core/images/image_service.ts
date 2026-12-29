import { DocumentService, GeneratedFileDto } from "../documents/document_service";
import { UsageRepository } from "../../repository/usage_repository";
import { priceOf } from "../../service/usage_pricing";
import { logger } from "../../infra/observability";

export type ImageSize = "1024x1024" | "1536x1024" | "1024x1536" | "auto";
export type ImageQuality = "low" | "medium" | "high" | "auto";
export const SIZES: ImageSize[] = ["1024x1024", "1536x1024", "1024x1536", "auto"];
export const QUALITIES: ImageQuality[] = ["low", "medium", "high", "auto"];

// What one image costs when the model isn't on the price list (or the API
// doesn't report tokens): OpenAI's per-image prices for a square image.
const PER_IMAGE_USD: Record<ImageQuality, number> = {
    low: Number(process.env.IMAGE_USD_LOW ?? 0.011),
    medium: Number(process.env.IMAGE_USD_MEDIUM ?? 0.042),
    high: Number(process.env.IMAGE_USD_HIGH ?? 0.167),
    auto: Number(process.env.IMAGE_USD_MEDIUM ?? 0.042),
};

export class ImageError extends Error {
    constructor(message: string, public status = 400) { super(message); }
}

type Deps = {
    apiKey: string;
    docs: DocumentService;
    usage: UsageRepository;
    // Same check as a chat turn: a message when the user is over their plan's credits.
    quota?: (userId: string) => Promise<string | null>;
    model?: string;
    perHour?: number;
    fetchFn?: typeof fetch;
};

// Pictures made on request (generate_image tool), with OpenAI's image model
// on the app's own key. Each image is saved like the assistant's Word files
// (download card, sent as a file on WhatsApp/Telegram) and charged to the
// user's credits as its own usage row ("image").
export class ImageService {
    readonly model: string;
    private recent = new Map<string, number[]>();

    constructor(private deps: Deps) {
        this.model = deps.model || process.env.IMAGE_MODEL || "gpt-image-1";
    }

    async generate(userId: string, sessionId: string | null, args: { prompt?: unknown; size?: unknown; quality?: unknown; filename?: unknown }, signal?: AbortSignal): Promise<GeneratedFileDto & { revised_prompt?: string }> {
        const prompt = String(args.prompt ?? "").trim();
        if (!prompt) throw new ImageError("Describe the picture to make (prompt).");
        if (prompt.length > 4000) throw new ImageError("The description is too long (4000 characters at most).");
        const size = SIZES.includes(args.size as ImageSize) ? (args.size as ImageSize) : "1024x1024";
        const quality = QUALITIES.includes(args.quality as ImageQuality) ? (args.quality as ImageQuality) : "medium";

        const blocked = await this.deps.quota?.(userId).catch(() => null);
        if (blocked) throw new ImageError(blocked, 402);
        this.checkRate(userId);

        const res = await (this.deps.fetchFn ?? fetch)("https://api.openai.com/v1/images/generations", {
            method: "POST",
            headers: { authorization: `Bearer ${this.deps.apiKey}`, "content-type": "application/json" },
            body: JSON.stringify({ model: this.model, prompt, size, quality, n: 1 }),
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(180_000)]) : AbortSignal.timeout(180_000),
        });
        const json: any = await res.json().catch(() => ({}));
        if (!res.ok) {
            const code = String(json?.error?.code ?? "");
            logger.warn({ status: res.status, code }, "image generation failed");
            if (code === "moderation_blocked" || /safety|moderation/i.test(String(json?.error?.message ?? ""))) {
                throw new ImageError("The image service declined this request (safety rules). Try describing it differently.");
            }
            if (res.status === 429) throw new ImageError("The image service is busy. Try again in a minute.", 429);
            throw new ImageError(`Couldn't make the image (${res.status}).`, 502);
        }
        const b64 = json?.data?.[0]?.b64_json;
        if (typeof b64 !== "string" || !b64) throw new ImageError("The image service returned no image.", 502);

        // Charged before saving: the provider has billed it either way.
        await this.record(userId, sessionId, json?.usage, quality);
        const file = await this.deps.docs.saveFile(userId, sessionId, `${fileName(args.filename, prompt)}.png`, "image/png", Buffer.from(b64, "base64"));
        const revised = json?.data?.[0]?.revised_prompt;
        return { ...file, ...(typeof revised === "string" ? { revised_prompt: revised } : {}) };
    }

    // Token-priced when the model is on the price list (text in, image out), else per image.
    costUsd(usage: any, quality: ImageQuality): number {
        const p = priceOf(this.model);
        const input = Number(usage?.input_tokens ?? 0), output = Number(usage?.output_tokens ?? 0);
        if (p && (input || output)) return (input * p.input + output * p.output) / 1_000_000;
        return PER_IMAGE_USD[quality];
    }

    private async record(userId: string, sessionId: string | null, usage: any, quality: ImageQuality): Promise<void> {
        const entry = {
            userId, sessionId, kind: "image" as const, provider: "openai", model: this.model, requests: 1, byok: false, keyId: null,
            input_tokens: Math.max(0, Math.round(Number(usage?.input_tokens) || 0)),
            output_tokens: Math.max(0, Math.round(Number(usage?.output_tokens) || 0)),
            cache_read_tokens: 0, cache_write_tokens: 0,
            estimated: !usage, costUsd: this.costUsd(usage, quality),
        };
        for (let attempt = 1; ; attempt++) {
            try {
                return await this.deps.usage.record(entry);
            } catch (e) {
                if (attempt >= 3) return void console.error("[usage] LOST image usage row:", JSON.stringify(entry), e);
                await new Promise((r) => setTimeout(r, 200 * attempt));
            }
        }
    }

    // A runaway loop shouldn't spend a plan's credits on pictures.
    private checkRate(userId: string): void {
        const limit = this.deps.perHour ?? Number(process.env.IMAGE_MAX_PER_HOUR ?? 20);
        const now = Date.now();
        const times = (this.recent.get(userId) ?? []).filter((t) => now - t < 3_600_000);
        if (times.length >= limit) throw new ImageError(`You've made ${limit} images in the last hour. Try again later.`, 429);
        times.push(now);
        this.recent.set(userId, times);
        if (this.recent.size > 10_000) this.recent.delete(this.recent.keys().next().value!);
    }
}

function fileName(raw: unknown, prompt: string): string {
    const base = (typeof raw === "string" && raw.trim() ? raw : prompt.split(/\s+/).slice(0, 6).join(" "))
        .replace(/\.(png|jpe?g|webp)$/i, "").replace(/[^\p{L}\p{N} _-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60);
    return base || "image";
}
