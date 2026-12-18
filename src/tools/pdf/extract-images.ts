import { LazyPackage } from '../../utils/lazy-package.js';
import { closePdfDocument } from './utils.js';
import { pdfBlockBytes, pdfImageBlock } from './response-budget.js';

export interface ImageInfo {
    /** Object ID within PDF */
    objId: number;
    width: number;
    height: number;
    /** Raw image data as base64 */
    data: string;
    /** MIME type of the image */
    mimeType: string;
    /** Original size in bytes before compression */
    originalSize?: number;
    /** Compressed size in bytes */
    compressedSize?: number;
}

export interface PageImages {
    pageNumber: number;
    images: ImageInfo[];
}

export interface ImageCompressionOptions {
    /** Output format: 'jpeg' | 'webp' */
    format?: 'jpeg' | 'webp';
    /** Quality for lossy formats (0-100, default 85) */
    quality?: number;
    /** Maximum dimension to resize to (maintains aspect ratio) */
    maxDimension?: number;
}

/** Internal budget for an ordered, complete prefix of pages. */
export interface ImageExtractionBudget {
    remainingBytes: number;
    textBytes: ReadonlyMap<number, number>;
    signal?: AbortSignal;
}

// import(): unpdf is an ES module only. If it fails, Node keeps it failed until a restart.
export const unpdfPackage = new LazyPackage('unpdf', 'PDF reading support', () => import('unpdf'), true);

/**
 * Optimized image extraction from PDF using unpdf's built-in extractImages method
 * @param pdfBuffer PDF file as Uint8Array
 * @param pageNumbers Optional array of specific page numbers to process
 * @param compressionOptions Image compression settings
 * @returns Record of page numbers to extracted images
 */
export async function extractImagesFromPdf(
    pdfBuffer: Uint8Array,
    pageNumbers?: number[],
    compressionOptions: ImageCompressionOptions = {},
    budget?: ImageExtractionBudget
): Promise<Record<number, ImageInfo[]>> {
    const { getDocumentProxy, extractImages } = await unpdfPackage.load();
    const pdfDocument = await getDocumentProxy(pdfBuffer);

    const pagesToProcess = pageNumbers || Array.from({ length: pdfDocument.numPages }, (_, i) => i + 1);

    const pageResults: Record<number, ImageInfo[]> = {};

    const extractPage = async (pageNum: number, imageBudget?: number) => {
        let bytes = 0;
        const images: ImageInfo[] = [];
        budget?.signal?.throwIfAborted();
        if (pageNum < 1 || pageNum > pdfDocument.numPages) {
            return { pageNum, images, bytes, complete: true };
        }
        try {
            const extractedImages = await extractImages(pdfDocument, pageNum);
            for (let index = 0; index < extractedImages.length; index++) {
                budget?.signal?.throwIfAborted();
                const img = extractedImages[index];
                try {
                    const converted = await convertRawImageToBase64(
                        img.data, img.width, img.height, img.channels, compressionOptions
                    );
                    budget?.signal?.throwIfAborted();
                    if (!converted) continue;
                    const image = {
                        objId: index, width: img.width, height: img.height,
                        data: converted.data, mimeType: converted.mimeType,
                        originalSize: img.data.length,
                        compressedSize: Math.round(converted.data.length * 0.75)
                    };
                    if (imageBudget !== undefined) {
                        bytes += pdfBlockBytes(pdfImageBlock(image));
                        if (bytes > imageBudget) {
                            // A page is atomic: discard the incomplete candidate
                            // and do not convert the remaining images.
                            return { pageNum, images: [], bytes: 0, complete: false };
                        }
                    }
                    images.push(image);
                } catch (error) {
                    budget?.signal?.throwIfAborted();
                    // Preserve existing best-effort handling of decode failures.
                    console.warn(`Failed to convert image ${index} on page ${pageNum}:`, error instanceof Error ? error.message : String(error));
                }
            }
        } catch (error) {
            budget?.signal?.throwIfAborted();
            console.warn(`Failed to extract images from page ${pageNum}:`, error instanceof Error ? error.message : String(error));
            return { pageNum, images: [], bytes: 0, complete: true };
        }
        return { pageNum, images, bytes, complete: true };
    };

    try {
        if (budget) {
            // Ordered, sequential processing prevents later page conversions
            // from accumulating after the response budget has been exhausted.
            let remaining = budget.remainingBytes;
            for (const pageNum of pagesToProcess) {
                budget.signal?.throwIfAborted();
                const textBytes = budget.textBytes.get(pageNum);
                if (textBytes === undefined || textBytes > remaining) break;
                const page = await extractPage(pageNum, remaining - textBytes);
                if (!page.complete) break;
                pageResults[pageNum] = page.images;
                remaining -= textBytes + page.bytes;
            }
        } else {
            // Preserve parallel extraction for existing unbounded callers.
            const batchSize = 5;
            for (let i = 0; i < pagesToProcess.length; i += batchSize) {
                const results = await Promise.all(pagesToProcess.slice(i, i + batchSize)
                    .map(pageNum => extractPage(pageNum)));
                for (const page of results) pageResults[page.pageNum] = page.images;
            }
        }
    } finally {
        // Clean up document
        try {
            if (typeof pdfDocument.cleanup === 'function') {
                await pdfDocument.cleanup(false);
            }
        } catch (e) { /* Ignore cleanup errors */ }
        await closePdfDocument(pdfDocument);
    }

    return pageResults;
}

/**
 * Convert raw image data to compressed base64 using sharp
 */
async function convertRawImageToBase64(
    data: Uint8ClampedArray,
    width: number,
    height: number,
    channels: number,
    options: ImageCompressionOptions = {}
): Promise<{ data: string; mimeType: string } | null> {
    const {
        format = 'webp',
        quality = 85,
        maxDimension = 1200
    } = options;

    // Smart resizing - only resize large images
    let targetWidth = width;
    let targetHeight = height;

    if (width > maxDimension || height > maxDimension) {
        const scale = maxDimension / Math.max(width, height);
        targetWidth = Math.round(width * scale);
        targetHeight = Math.round(height * scale);
    }

    try {
        // Try to dynamically import sharp
        const sharp = (await import('sharp')).default;

        // sharp takes Buffer, Uint8Array, etc.
        // unpdf returns Uint8ClampedArray, which works with Buffer.from()
        let pipeline = sharp(Buffer.from(data), {
            raw: {
                width,
                height,
                channels: channels as 1 | 2 | 3 | 4
            }
        });

        if (targetWidth !== width || targetHeight !== height) {
            pipeline = pipeline.resize(targetWidth, targetHeight);
        }

        let outputBuffer: Buffer;
        let mimeType: string;

        if (format === 'jpeg') {
            outputBuffer = await pipeline.jpeg({ quality }).toBuffer();
            mimeType = 'image/jpeg';
        } else {
            // Default to webp
            outputBuffer = await pipeline.webp({ quality }).toBuffer();
            mimeType = 'image/webp';
        }

        return {
            data: outputBuffer.toString('base64'),
            mimeType
        };
    } catch (error) {
        console.warn('Image conversion failed (likely missing sharp or invalid data):', error instanceof Error ? error.message : String(error));
        return null;
    }
}