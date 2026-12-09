/** Resolve a native item using the same settings and extension registry as the host. */
export async function locateNativeItem(sdk, pmRoot, id) {
    const settings = await sdk.readSettings(pmRoot);
    const registry = sdk.resolveItemTypeRegistry(settings, sdk.getActiveExtensionRegistrations());
    const located = await sdk.locateItem(pmRoot, id, settings.id_prefix, settings.item_format, registry.type_to_folder);
    return { settings, located };
}
//# sourceMappingURL=native-item.js.map