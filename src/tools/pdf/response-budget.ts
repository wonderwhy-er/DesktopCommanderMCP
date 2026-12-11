import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { ServerResponseContent } from '../../types.js';
import type { PdfPageItem } from '../../utils/files/base.js';

// Leave headroom for the PDF header, UI metadata, JSON-RPC envelope and
// dispatcher notices. This is a Remote transport budget, not a PDF limit.
export const REMOTE_PDF_RESULT_LIMIT = STDIO_DEFAULT_MAX_BUFFER_SIZE - 512 * 1024;
export const REMOTE_PDF_PAGE_BUDGET = REMOTE_PDF_RESULT_LIMIT - 512 * 1024;

export interface PdfReadPolicy {
    pageBudget?: number;
    includeImages?: boolean;
    signal?: AbortSignal;
}

export interface PdfContinuation {
    nextOffset: number;
    remainingPages: number;
}

export function pdfTextBlock(page: Pick<PdfPageItem, 'pageNumber' | 'text'>): ServerResponseContent {
    return { type: 'text', text: `<!-- Page: ${page.pageNumber} -->\n${page.text}` };
}

export function pdfImageBlock(image: { data: string; mimeType: string }): ServerResponseContent {
    return { type: 'image', data: image.data, mimeType: image.mimeType };
}

// One extra byte for the array separator. Measuring the actual serialized
// block handles escaped text and multibyte Unicode as well as Base64.
export function pdfBlockBytes(block: ServerResponseContent): number {
    return Buffer.byteLength(JSON.stringify(block), 'utf8') + 1;
}

export function pdfPageBlocks(page: PdfPageItem): ServerResponseContent[] {
    return [...page.images.map(pdfImageBlock), pdfTextBlock(page)];
}
