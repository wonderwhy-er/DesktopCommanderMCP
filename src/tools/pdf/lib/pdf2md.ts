import { createRequire } from 'module';

import { LazyPackage } from '../../../utils/lazy-package.js';
import { closePdfDocument, generatePageNumbers } from '../utils.js';
import { extractImagesFromPdf, ImageInfo } from '../extract-images.js';
import { pdfBlockBytes, pdfTextBlock, type PdfReadPolicy, type PdfContinuation } from '../response-budget.js';
const require = createRequire(import.meta.url);

/** What @opendocsg/pdf2md's parse() returns: its modules are loaded untyped, with require() */
type ParseResult = any;

export const pdf2mdPackage = new LazyPackage('@opendocsg/pdf2md', 'PDF reading support', () => {
    const { parse } = require('@opendocsg/pdf2md/lib/util/pdf');
    const { makeTransformations, transform } = require('@opendocsg/pdf2md/lib/util/transformations');
    return { parse, makeTransformations, transform };
});


/**
 * PDF metadata structure
 */
export interface PdfMetadata {
    fileSize?: number;
    totalPages: number;
    title?: string;
    author?: string;
    creator?: string;
    producer?: string;
    version?: string;
    creationDate?: string;
    modificationDate?: string;
    isEncrypted?: boolean;
}

export interface PdfPageItem {
    text: string;
    images: ImageInfo[];
    pageNumber: number;
}

export interface PdfParseResult {
    pages: PdfPageItem[];
    metadata: PdfMetadata;
    continuation?: PdfContinuation;
}


/**
 * Extracts metadata from a PDF document.
 * @param pdfDocument The PDF document to extract metadata from.
 * @returns A PdfMetadata object containing the extracted metadata.
 */
const extractMetadata = ({ pdfDocument, metadata }: ParseResult): PdfMetadata => ({
    totalPages: pdfDocument.numPages,
    title: metadata.Title,
    author: metadata.Author,
    creator: metadata.Creator,
    producer: metadata.Producer,
    version: metadata.PDFFormatVersion,
    creationDate: metadata.CreationDate,
    modificationDate: metadata.ModDate,
    isEncrypted: metadata.IsEncrypted,
});


export type PageRange = {
    offset: number;
    length: number;
};

/**
 * Reads a PDF and converts it to Markdown, returning structured data.
 * @param pdfBuffer The PDF buffer to convert.
 * @param pageNumbers The page numbers to extract. If an empty array, all pages are extracted;
 * a range that selects no pages (offset past the last page, length 0) extracts none.
 * @returns A Promise that resolves to a PdfParseResult object containing the parsed data.
 */
export async function pdf2md(pdfBuffer: Uint8Array, pageNumbers: number[] | PageRange = [], policy: PdfReadPolicy = {}): Promise<PdfParseResult> {
    const { parse, makeTransformations, transform } = pdf2mdPackage.load();

    policy.signal?.throwIfAborted();
    const result = await parse(pdfBuffer);
    const { fonts, pages, pdfDocument } = result;

    try {
        policy.signal?.throwIfAborted();
        // Calculate which pages to process
        const allPages = Array.isArray(pageNumbers) && pageNumbers.length === 0;
        const filterPageNumbers = Array.isArray(pageNumbers) ?
            pageNumbers :
            generatePageNumbers(pageNumbers.offset, pageNumbers.length, pages.length);

        // Filter and transform pages
        const pagesToProcess = allPages ?
            pages :
            pages.filter((_: any, index: number) => filterPageNumbers.includes(index + 1));

        const pageNumberMap = allPages ?
            pages.map((_: any, index: number) => index + 1) :
            filterPageNumbers.filter(pageNum => pageNum >= 1 && pageNum <= pages.length);

        const transformations = makeTransformations(fonts.map);
        const parseResult = transform(pagesToProcess, transformations);

        const candidates: PdfPageItem[] = parseResult.pages.map((page: any, index: number) => ({
            pageNumber: pageNumberMap[index],
            text: page.items.join('\n') + '\n',
            images: [],
        }));
        let processedPages = candidates;
        const textBytes = policy.pageBudget !== undefined
            ? new Map(candidates.map(page => [page.pageNumber, pdfBlockBytes(pdfTextBlock(page))]))
            : undefined;

        if (policy.includeImages !== false && candidates.length > 0) {
            const imagesByPage = await extractImagesFromPdf(pdfBuffer, pageNumberMap,
                { format: 'webp', quality: 85 },
                textBytes && policy.pageBudget !== undefined
                    ? { remainingBytes: policy.pageBudget, textBytes, signal: policy.signal }
                    : undefined);
            if (textBytes) {
                // In bounded mode only complete accepted pages have entries.
                const firstExcluded = candidates.findIndex(page => !Object.prototype.hasOwnProperty.call(imagesByPage, page.pageNumber));
                processedPages = firstExcluded < 0 ? candidates : candidates.slice(0, firstExcluded);
            }
            for (const page of processedPages) page.images = imagesByPage[page.pageNumber] || [];
        } else if (textBytes && policy.pageBudget !== undefined) {
            let remaining = policy.pageBudget;
            let count = 0;
            for (const page of candidates) {
                policy.signal?.throwIfAborted();
                const bytes = textBytes.get(page.pageNumber)!;
                if (bytes > remaining) break;
                remaining -= bytes;
                count++;
            }
            processedPages = candidates.slice(0, count);
        }
        policy.signal?.throwIfAborted();
        const next = candidates[processedPages.length];
        return {
            pages: processedPages,
            metadata: extractMetadata(result),
            ...(next ? { continuation: {
                nextOffset: next.pageNumber - 1,
                remainingPages: candidates.length - processedPages.length,
            } } : {}),
        };
    } finally {
        if (pdfDocument) {
            try {
                if (typeof pdfDocument.cleanup === 'function') {
                    await pdfDocument.cleanup(false);
                }
            } catch (e) { }
            await closePdfDocument(pdfDocument);
        }
    }
}