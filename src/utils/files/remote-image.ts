import fs from 'fs/promises';
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { FileResult, ImageRegion } from './base.js';

// Base64 expands every 3 input bytes to 4 output bytes. Reserve room for
// metadata, JSON framing and advisory text before allocating an inline image.
const MAX_INLINE_BYTES = Math.floor((STDIO_DEFAULT_MAX_BUFFER_SIZE - 640 * 1024) / 4) * 3;
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 4 * 1024 * 1024;
const MAX_INPUT_PIXELS = 40_000_000;
const STATIC_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);
let activePreviews = 0;

class UnsupportedImageRegionError extends Error {
    constructor() {
        super('Image region requires a non-animated PNG, JPEG, or WebP image.');
    }
}

function oversized(mimeType: string): Error {
    return new Error(`Image exceeds the safe remote response limit for ${mimeType}. Read a smaller copy or resize the image; the original file is unchanged.`);
}

// APNG animation is not reliably exposed as multiple pages by all PNG
// decoders. Inspect PNG chunk headers before producing a static preview.
function isAnimatedPng(input: Buffer): boolean {
    let pos = 8;
    while (pos + 12 <= input.length) {
        const size = input.readUInt32BE(pos);
        const type = input.toString('ascii', pos + 4, pos + 8);
        if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') return true;
        if (type === 'IEND' || size > input.length - pos - 12) break;
        pos += size + 12;
    }
    return false;
}

function matchesRasterFormat(input: Buffer, mimeType: string): boolean {
    if (mimeType === 'image/png') return input.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    if (mimeType === 'image/jpeg') return input.length >= 3 && input[0] === 255 && input[1] === 216 && input[2] === 255;
    return mimeType === 'image/webp' && input.toString('ascii', 0, 4) === 'RIFF' && input.toString('ascii', 8, 12) === 'WEBP';
}

async function makePreview(input: Buffer, mimeType: string, signal?: AbortSignal, region?: ImageRegion): Promise<FileResult> {
    if (!matchesRasterFormat(input, mimeType)) throw oversized(mimeType);
    if (mimeType === 'image/png' && isAnimatedPng(input)) {
        throw region ? new UnsupportedImageRegionError() : oversized(mimeType);
    }
    signal?.throwIfAborted();
    const sharp = (await import('sharp')).default;
    const source = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' });
    const meta = await source.metadata();
    if ((meta.pages ?? 1) !== 1) throw region ? new UnsupportedImageRegionError() : oversized(mimeType);
    if (!meta.width || !meta.height || meta.width * meta.height > MAX_INPUT_PIXELS) throw oversized(mimeType);
    const originalWidth = meta.autoOrient?.width ?? meta.width;
    const originalHeight = meta.autoOrient?.height ?? meta.height;

    if (region) {
        if (region.left > originalWidth - region.width || region.top > originalHeight - region.height) {
            throw new Error('Image region is outside the display-oriented image bounds.');
        }
        const { data, info } = await source.clone().autoOrient().extract(region).png()
            .timeout({ seconds: 10 }).toBuffer({ resolveWithObject: true });
        signal?.throwIfAborted();
        if (data.length > MAX_PREVIEW_BYTES) throw new Error('PNG crop exceeds the response budget; request a smaller region.');
        return {
            content: data.toString('base64'), mimeType: 'image/png',
            metadata: { isImage: true, imagePreview: {
                originalWidth, originalHeight, width: info.width, height: info.height, region,
            } },
        };
    }

    // Start with a useful full-image overview. Prefer PNG for screenshots
    // and diagrams; keep transparency when falling back to WebP. Never
    // pass off a re-encoded image as the original.
    const firstFormat = mimeType === 'image/png' ? 'png' : mimeType === 'image/jpeg' ? 'jpeg' : 'webp';
    const attempts = [
        { dimension: 2048, format: firstFormat, quality: 85 },
        { dimension: 2048, format: 'webp', quality: 85 },
        { dimension: 1200, format: 'webp', quality: 80 },
    ] as const;
    for (const attempt of attempts.filter((a, i) => i !== 1 || firstFormat !== 'webp')) {
        signal?.throwIfAborted();
        let pipeline = source.clone().autoOrient().resize({
            width: attempt.dimension, height: attempt.dimension,
            fit: 'inside', withoutEnlargement: true,
        }).timeout({ seconds: 10 });
        if (attempt.format === 'png') pipeline = pipeline.png();
        else if (attempt.format === 'jpeg') pipeline = pipeline.jpeg({ quality: attempt.quality, chromaSubsampling: '4:4:4' });
        else pipeline = pipeline.webp({ quality: attempt.quality });
        const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
        signal?.throwIfAborted();
        if (data.length <= MAX_PREVIEW_BYTES) {
            return {
                content: data.toString('base64'),
                mimeType: `image/${attempt.format}`,
                metadata: {
                    isImage: true,
                    imagePreview: {
                        originalWidth, originalHeight,
                        width: info.width, height: info.height,
                    },
                },
            };
        }
    }
    throw oversized(mimeType);
}

/**
 * Remote single-image read. Bound the encoded input before allocating it,
 * retain small originals byte-for-byte, and only make an explicitly labelled
 * preview when the caller permits it. The source is never written.
 */
export async function readRemoteImage(path: string, mimeType: string, mode: 'auto' | 'original', signal?: AbortSignal, region?: ImageRegion): Promise<FileResult> {
    let reserved = false;
    try {
        signal?.throwIfAborted();
        const initial = await fs.stat(path);
        if (!initial.isFile()) throw new Error('Remote image reads require a regular file.');
        const fd = await fs.open(path, 'r');
        let buffer: Buffer;
        let needsPreview: boolean;
        try {
            const stat = await fd.stat();
            if (!stat.isFile()) throw new Error('Remote image reads require a regular file.');
            needsPreview = stat.size > MAX_INLINE_BYTES || region !== undefined;
            if (region && !STATIC_MIME.has(mimeType)) throw new UnsupportedImageRegionError();
            if (needsPreview && (mode === 'original' || !STATIC_MIME.has(mimeType) || stat.size > MAX_INPUT_BYTES)) {
                throw oversized(mimeType);
            }
            if (needsPreview) {
                // Reserve before allocating the encoded source, not just before
                // decoding. Do not accumulate unbounded concurrent preview inputs.
                if (activePreviews >= 2) throw new Error('Remote image preview workers are busy; retry the read shortly.');
                activePreviews++;
                reserved = true;
            }
            buffer = Buffer.allocUnsafe(stat.size);
            let offset = 0;
            while (offset < buffer.length) {
                signal?.throwIfAborted();
                const { bytesRead } = await fd.read(buffer, offset, Math.min(1024 * 1024, buffer.length - offset), offset);
                if (!bytesRead) throw new Error('Image changed while reading; retry.');
                offset += bytesRead;
            }
            const after = await fd.stat();
            if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('Image changed while reading; retry.');
        } finally { await fd.close(); }
        signal?.throwIfAborted();
        if (!needsPreview) return { content: buffer.toString('base64'), mimeType, metadata: { isImage: true } };
        try {
            return await makePreview(buffer, mimeType, signal, region);
        } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof UnsupportedImageRegionError) throw error;
            // An unsupported codec, malformed image, or pixel/time limit must
            // not fall back to returning the original oversized bytes.
            throw new Error(`Cannot generate a bounded remote image preview: ${error instanceof Error ? error.message : String(error)}. Read a smaller copy or resize the image.`);
        }
    } finally { if (reserved) activePreviews--; }
}
