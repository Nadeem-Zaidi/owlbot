import { ToolDefinition } from "../../types/type";
import type { ImageService } from "./image_service";

// Image generation is an opt-in pack, like Word & Excel: Auto mode turns it
// on for every turn, and an agent can turn it on in its settings.
export const IMAGES_PACK = "images";
export const IMAGE_TOOL = "generate_image";

export function createImageTools(images: ImageService): ToolDefinition[] {
    return [{
        name: IMAGE_TOOL,
        pack: IMAGES_PACK,
        description:
            "Makes a new picture from a text description: illustrations, photos, logos, icons, posters, banners, diagrams-as-art, wallpapers, cartoons. " +
            "Use it only when the user asks for a picture to be created or changed (for a change, describe the whole new picture again). " +
            "Write a detailed prompt in English: subject, style, composition, colours, lighting, any text to show in quotes. " +
            "Each image costs the user credits, so make one image per request unless they ask for more. " +
            "The user sees the picture in the chat; reply in a sentence or two and don't describe it at length.",
        parameters: {
            type: "object",
            properties: {
                prompt: { type: "string", description: "Detailed description of the picture" },
                size: { type: "string", enum: ["1024x1024", "1536x1024", "1024x1536", "auto"], description: "Square (default), landscape or portrait" },
                quality: { type: "string", enum: ["low", "medium", "high"], description: "medium (default); high costs about 4× more, low is a quick draft" },
                filename: { type: "string", description: "Optional file name without extension" },
            },
            required: ["prompt"],
        },
        execute: async (args, ctx) => {
            if (!ctx.userId) throw new Error("Making images needs a signed-in user.");
            const file = await images.generate(ctx.userId, ctx.sessionId ?? null, args, ctx.signal);
            const { revised_prompt, ...generated_file } = file;
            return {
                generated_file,
                ...(revised_prompt ? { revised_prompt } : {}),
                note: "The user sees this picture in the chat (and gets it as a file on WhatsApp/Telegram). Reply in one or two sentences.",
            };
        },
    }];
}
