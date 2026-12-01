import { requireOptionalNativeModule, type EventSubscription } from "expo-modules-core";

/** A TextInput takes images when its nativeID starts with this. */
export const RICH_PASTE_INPUT = "rich-paste";

export type PastedImage = {
  /** The nativeID of the field it went into. */
  input: string;
  mime: string;
  /** Its bytes, base64. */
  data?: string;
  error?: "unreadable" | "too_big";
};

type RichPasteModule = {
  start(): boolean;
  addListener(event: "onImage", listener: (e: PastedImage) => void): EventSubscription;
};

const native = requireOptionalNativeModule<RichPasteModule>("RichPaste");

/**
 * Images a keyboard inserts or a field's Paste brings, into fields whose nativeID
 * starts with RICH_PASTE_INPUT. Android 12+ only; elsewhere nothing arrives.
 */
export function onPastedImage(listener: (e: PastedImage) => void): () => void {
  if (!native) return () => {};
  native.start();
  const sub = native.addListener("onImage", listener);
  return () => sub.remove();
}
