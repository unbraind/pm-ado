import type * as Sdk from "@unbrained/pm-cli/sdk";
/** Resolve a native item using the same settings and extension registry as the host. */
export declare function locateNativeItem(sdk: typeof Sdk, pmRoot: string, id: string): Promise<{
    settings: Sdk.PmSettings;
    located: Sdk.LocatedItem | null;
}>;
//# sourceMappingURL=native-item.d.ts.map