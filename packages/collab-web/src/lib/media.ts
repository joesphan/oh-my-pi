import type { ImageContent } from "@oh-my-pi/pi-wire";

export interface PreparedImage {
	id: string;
	content: ImageContent;
	preview: string;
	name: string;
}

const MAX_IMAGE_EDGE = 2048;
const MAX_ORIGINAL_BYTES = 4 * 1024 * 1024;
let imageSeq = 0;

function readAsDataUrl(file: Blob): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const reader = new FileReader();
	reader.onload = () => resolve(String(reader.result ?? ""));
	reader.onerror = () => reject(reader.error ?? new Error("could not read image"));
	reader.readAsDataURL(file);
	return promise;
}

function loadImage(src: string): Promise<HTMLImageElement> {
	const { promise, resolve, reject } = Promise.withResolvers<HTMLImageElement>();
	const img = new Image();
	img.onload = () => resolve(img);
	img.onerror = () => reject(new Error("could not decode image"));
	img.src = src;
	return promise;
}

function base64FromDataUrl(dataUrl: string): string {
	const comma = dataUrl.indexOf(",");
	return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

export function mimeFromDataUrl(dataUrl: string, fallback = "image/png"): string {
	const match = /^data:([^;,]+)/.exec(dataUrl);
	return match?.[1] || fallback;
}

/** Decode/downscale a pasted or picked image into a bounded base64 ImageContent block. */
export async function prepareImageFile(file: File): Promise<PreparedImage> {
	if (!file.type.startsWith("image/")) throw new Error("only image attachments are supported");
	if (file.size > 25 * 1024 * 1024) throw new Error("image is larger than 25 MiB");
	const original = await readAsDataUrl(file);
	const img = await loadImage(original);
	const width = img.naturalWidth || img.width;
	const height = img.naturalHeight || img.height;
	if (!width || !height) throw new Error("image has no dimensions");
	let dataUrl = original;
	let mimeType = file.type || mimeFromDataUrl(original);
	const needsResize = width > MAX_IMAGE_EDGE || height > MAX_IMAGE_EDGE || file.size > MAX_ORIGINAL_BYTES;
	if (needsResize) {
		const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(width, height));
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(width * scale));
		canvas.height = Math.max(1, Math.round(height * scale));
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("canvas unavailable");
		ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
		const preferPng = file.type === "image/png" && file.size <= 2 * 1024 * 1024;
		mimeType = preferPng ? "image/png" : "image/jpeg";
		dataUrl = canvas.toDataURL(mimeType, 0.9);
		if (dataUrl === "data:,") throw new Error("image encoding failed");
	}
	const id = `img-${Date.now().toString(36)}-${++imageSeq}`;
	return {
		id,
		content: { type: "image", data: base64FromDataUrl(dataUrl), mimeType },
		preview: dataUrl,
		name: file.name || "pasted image",
	};
}

export function blobToBase64(blob: Blob): Promise<string> {
	return readAsDataUrl(blob).then(base64FromDataUrl);
}
