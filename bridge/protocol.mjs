/**
 * Bridge-side entry point for the shared gemini-advice protocol.
 *
 * The canonical implementation lives in the extension package; the bridge
 * imports it through this module so both sides always share one definition of
 * the wire constants, validators and envelope helpers.
 */
export * from "../extension/lib/protocol.js";
