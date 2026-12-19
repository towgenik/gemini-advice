// Shared native-messaging/WebSocket framing utilities for the bridge.
//
// The single implementation lives in extension/lib/framing.js so the
// extension service worker and the Node bridge cannot drift; this module is
// the bridge's stable import surface.

export * from "../extension/lib/framing.js";
