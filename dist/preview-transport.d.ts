/** Bound preview requests to one timeout and refuse all HTTP redirects. */
export declare function previewTransport(method: string, url: string, body: string | undefined, headers: Readonly<Record<string, string>>): Promise<{
    status: number;
    body: string;
}>;
//# sourceMappingURL=preview-transport.d.ts.map