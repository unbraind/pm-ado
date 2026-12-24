/** Maximum preview response bytes for delivery link and team settings requests. */
export declare const PREVIEW_RESPONSE_BYTES = 1048576;
/** Bound preview requests to one timeout and refuse all HTTP redirects. */
export declare function previewTransport(method: string, url: string, body: string | undefined, headers: Readonly<Record<string, string>>): Promise<{
    status: number;
    body: string;
}>;
//# sourceMappingURL=preview-transport.d.ts.map