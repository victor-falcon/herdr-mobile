// Everything that types into a terminal: the key bar, direct typing through a
// hidden field, and the message composer. Raw bytes go on the attach stream
// (instant, and hc's "someone is typing" hold doesn't apply to them); before it
// is attached, keys and text go through hc instead.
import Ionicons from "@expo/vector-icons/Ionicons";
import * as Clipboard from "expo-clipboard";
import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type RefObject } from "react";
import { ActivityIndicator, Alert, Keyboard, Pressable, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { onPastedImage, RICH_PASTE_INPUT, type PastedImage } from "../../modules/rich-paste";
import { utf8Encode } from "../hc/bytes";
import { HcError, type HcConnection } from "../hc/connection";
import { updateSettings, useSettings } from "../settings";
import type { IconName } from "../ui/icons";
import { corners, MorphPressable, type Corners } from "../ui/press";
import { fonts, makeStyles, shape, space, typography, useColors } from "../ui/theme";
import { CLUSTER_START, KEY_ROWS, hcKeyName, keyBytes, type BarKey } from "./keys";
import type { TerminalHandle } from "./TerminalView";
import { typedText, withCtrl } from "./typing";

export type TerminalInputHandle = { openKeyboard(): void };

type Props = {
  /** Resets typing state when it changes. */
  sessionKey: string;
  route: { conn: HcConnection; address: string };
  terminal: RefObject<TerminalHandle | null>;
  keyboardHeight: number;
};

const NAMED: Record<string, string> = { " ": "space", "\x7f": "backspace", "\r": "enter" };

/** The two fields that take images, told apart when one arrives. */
const MESSAGE_FIELD = `${RICH_PASTE_INPUT}-message`;
const DIRECT_FIELD = `${RICH_PASTE_INPUT}-direct`;

/** terminal.put takes at most this much. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = { "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/heic": "heic" };

export const TerminalInput = forwardRef<TerminalInputHandle, Props>(function TerminalInput({ sessionKey, route, terminal, keyboardHeight }, ref) {
  const colors = useColors();
  const styles = useStyles();
  const settings = useSettings();
  const insets = useSafeAreaInsets();
  const message = settings.inputMode === "message";
  const [ctrl, setCtrl] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const capture = useRef<TextInput>(null);
  const composer = useRef<TextInput>(null);
  const mirror = useRef("");
  const latest = useRef("");

  const fail = (e: unknown) => Alert.alert("Could not reach it", e instanceof Error ? e.message : String(e));
  const call = (method: string, params: object) => route.conn.call(method, { terminal: route.address, ...params });

  const resetMirror = () => {
    mirror.current = "";
    capture.current?.clear();
  };

  const changeText = (next: string) => {
    latest.current = next;
    setText(next);
  };

  useEffect(() => {
    changeText("");
    setCtrl(false);
    resetMirror();
  }, [sessionKey]);

  /** Bytes to the terminal; false when it is not attached yet. */
  const write = (chars: string) => {
    terminal.current?.scrollToBottom();
    return !!terminal.current?.write(utf8Encode(chars));
  };

  const pressKey = (name: string) => {
    resetMirror();
    if (name === "paste") return void paste();
    if (message && name === "ctrl+enter" && latest.current.trim()) return void sendNow();
    if (name.length === 1) {
      // A key that types itself, with ctrl applied like the keyboard does.
      const control = ctrl ? withCtrl(name) : null;
      if (control !== null) setCtrl(false);
      if (!write(control ?? name)) call("terminal.keys", { keys: [control === null ? name : `ctrl+${name}`] }).catch(fail);
      return;
    }
    if (!write(keyBytes(name, terminal.current?.appCursor() ?? false))) call("terminal.keys", { keys: [hcKeyName(name)] }).catch(fail);
  };

  const typeRaw = (chars: string) => {
    if (!chars) return;
    let out = chars;
    const control = ctrl ? withCtrl(out) : null;
    if (control !== null) {
      out = control;
      setCtrl(false);
    }
    if (!write(out)) call("terminal.keys", { keys: [...out].map((c) => NAMED[c] ?? c) }).catch(fail);
  };

  /** Text as one paste: wrapped when the program asked for bracketed paste, so a multi-line paste doesn't run line by line. */
  const pasteText = (raw: string) => {
    const clip = raw.replace(/\r?\n/g, "\r");
    if (!clip) return;
    const wrapped = terminal.current?.bracketedPaste() ? `\x1b[200~${clip}\x1b[201~` : clip;
    if (!write(wrapped)) call("terminal.send", { text: clip }).catch(fail);
  };

  // An agent can't see the phone's clipboard, but it reads a file by its path:
  // the image goes beside the terminal on its machine, and its path goes where
  // the image was pasted, the draft or the terminal.
  const attachImage = async (data: string, mime: string, into: "message" | "direct") => {
    if (data.length * 0.75 > MAX_IMAGE_BYTES) return Alert.alert("Image too big", "It can be at most 8 MB.");
    setUploading(true);
    try {
      const name = `image-${Date.now()}.${EXTENSIONS[mime] ?? "png"}`;
      const r = await call("terminal.put", { name, data });
      if (typeof r?.path !== "string") throw new Error("It did not say where the image landed.");
      if (into === "message") {
        const draft = latest.current;
        changeText(draft + (draft && !/\s$/.test(draft) ? " " : "") + r.path + " ");
      } else pasteText(r.path + " ");
    } catch (e) {
      fail(e);
    } finally {
      setUploading(false);
    }
  };

  // The paste key: an image on the clipboard (a copied screenshot) as one, else its text.
  const paste = async () => {
    if (await Clipboard.hasImageAsync()) {
      const image = await Clipboard.getImageAsync({ format: "png" });
      const data = image?.data.replace(/^data:[^,]*,/, "");
      if (data) return attachImage(data, "image/png", message ? "message" : "direct");
    }
    pasteText(await Clipboard.getStringAsync());
  };

  // Images Gboard inserts (its clipboard, stickers, GIFs) or a field's own Paste
  // brings. The listener is set once; the ref always holds this render's handler.
  const imageHandler = useRef<(e: PastedImage) => void>(() => {});
  imageHandler.current = (e) => {
    if (e.error) return Alert.alert(e.error === "too_big" ? "Image too big" : "Could not read the image", e.error === "too_big" ? "It can be at most 8 MB." : "The keyboard gave an image this app can't open.");
    if (e.data) void attachImage(e.data, e.mime, e.input === MESSAGE_FIELD ? "message" : "direct");
  };
  useEffect(() => onPastedImage((e) => imageHandler.current(e)), []);

  const onCaptureChange = (next: string) => {
    const out = typedText(mirror.current, next);
    mirror.current = next;
    typeRaw(out);
    // The line went to the terminal: start the mirror over.
    if (out.includes("\r")) resetMirror();
  };

  // The keyboard's own Enter is an action key on Android (✓ or ⏎); it submits
  // instead of typing a newline.
  const onCaptureSubmit = () => {
    typeRaw("\r");
    resetMirror();
  };

  /** Sends the draft, pasted and submitted; `then` runs once it went out. */
  const send = async (draft: string, force = false, then?: () => void) => {
    const body = draft.trimEnd();
    if (!body.trim() || sending) return;
    setSending(true);
    let sent = false;
    try {
      await call("terminal.send", { text: body, force });
      changeText("");
      sent = true;
    } catch (e) {
      if (!force && e instanceof HcError && /block/i.test(`${e.kind} ${e.message}`)) {
        Alert.alert("It is waiting on a question", "Typing now may answer its dialog.", [
          { text: "Cancel", style: "cancel" },
          { text: "Send anyway", onPress: () => void send(body, true, then) },
        ]);
      } else fail(e);
    } finally {
      setSending(false);
    }
    if (sent) then?.();
  };

  // ^⏎ on a drafted message: sent as usual, which queues it behind a working
  // agent, then ctrl+enter, which has the agent take it right away (or does
  // nothing when it is idle).
  const sendNow = () => send(latest.current, false, () => write(keyBytes("ctrl+enter", false)) || call("terminal.keys", { keys: ["ctrl+enter"] }).catch(fail));

  // Android keeps a hidden field focused after the keyboard is dismissed; blur
  // first so focusing opens the keyboard again.
  const openKeyboard = () => {
    if (message) return;
    const input = capture.current;
    if (!input) return;
    if (input.isFocused()) {
      input.blur();
      setTimeout(() => input.focus(), 60);
    } else input.focus();
  };

  useImperativeHandle(ref, () => ({ openKeyboard }));

  const toggleKeyboard = () => {
    if (keyboardHeight === 0) return openKeyboard();
    capture.current?.blur();
    Keyboard.dismiss();
  };

  const setMode = (next: "direct" | "message") => {
    resetMirror();
    setCtrl(false);
    void updateSettings({ inputMode: next });
    if (next === "direct") setTimeout(openKeyboard, 80);
  };

  const bottom = keyboardHeight ? 0 : insets.bottom;

  const slot = (k: BarKey, shapeOf?: Corners) => (
    <BarSlot
      key={k.key}
      slot={k}
      shapeOf={shapeOf}
      message={message}
      ctrl={ctrl}
      keyboardOpen={keyboardHeight > 0}
      onMode={() => setMode(message ? "direct" : "message")}
      onCtrl={() => setCtrl((c) => !c)}
      onKeyboard={toggleKeyboard}
      onKey={pressKey}
    />
  );

  return (
    <View style={styles.panel}>
      <View style={styles.keys}>
        {KEY_ROWS.map((row, r) => (
          <View key={r} style={styles.keyRow}>
            {row.slice(0, CLUSTER_START).map((k) => slot(k))}
            <View style={styles.cluster}>
              {row.slice(CLUSTER_START).map((k, i, cluster) => slot(k, clusterCorners(r, i, cluster.length, KEY_ROWS.length)))}
            </View>
          </View>
        ))}
      </View>
      {message ? (
        <View style={[styles.composer, { paddingBottom: bottom }]}>
          {/* The pill holds the padding (Android drops a TextInput's own) and focuses the field anywhere in it. */}
          <Pressable style={styles.field} onPress={() => composer.current?.focus()} accessible={false}>
            <TextInput
              ref={composer}
              nativeID={MESSAGE_FIELD}
              style={styles.input}
              value={text}
              onChangeText={changeText}
              placeholder="Message"
              placeholderTextColor={colors.onSurfaceVariant}
              autoCorrect
              spellCheck
              // Enter only breaks the line; the send button is the one way to send.
              multiline
              submitBehavior="newline"
            />
          </Pressable>
          <SendButton busy={sending || uploading} disabled={!text.trim()} onPress={() => void send(text)} />
        </View>
      ) : (
        <View style={{ height: bottom }}>
          <TextInput
            ref={capture}
            nativeID={DIRECT_FIELD}
            style={styles.capture}
            defaultValue=""
            onChangeText={onCaptureChange}
            onSubmitEditing={onCaptureSubmit}
            submitBehavior="submit"
            returnKeyType="send"
            onKeyPress={(e) => e.nativeEvent.key === "Backspace" && mirror.current === "" && typeRaw("\x7f")}
            multiline
            autoCapitalize="none"
            autoCorrect
            autoComplete="off"
            spellCheck
            importantForAutofill="no"
            caretHidden
          />
        </View>
      )}
    </View>
  );
});

const ICONS: Partial<Record<string, IconName>> = {
  paste: "clipboard-outline",
  enter: "return-down-back",
  up: "arrow-up",
  down: "arrow-down",
  left: "arrow-back",
  right: "arrow-forward",
};

/**
 * The arrow cluster is one connected group over two rows: tight inner corners,
 * and the group's own four outer corners on the keys at its corners. The
 * shared segmentCorners joins a single row, so it can't say this.
 */
function clusterCorners(row: number, index: number, count: number, rows: number): Corners {
  const [tl, tr, br, bl] = corners(CLUSTER_INNER);
  const top = row === 0;
  const bottom = row === rows - 1;
  const left = index === 0;
  const right = index === count - 1;
  return [top && left ? CLUSTER_OUTER : tl, top && right ? CLUSTER_OUTER : tr, bottom && right ? CLUSTER_OUTER : br, bottom && left ? CLUSTER_OUTER : bl];
}

/** One slot of the key bar: the bar's own controls, or a key it sends. */
function BarSlot({ slot, shapeOf, message, ctrl, keyboardOpen, onMode, onCtrl, onKeyboard, onKey }: {
  slot: BarKey;
  shapeOf?: Corners;
  message: boolean;
  ctrl: boolean;
  keyboardOpen: boolean;
  onMode: () => void;
  onCtrl: () => void;
  onKeyboard: () => void;
  onKey: (key: string) => void;
}) {
  switch (slot.key) {
    case "mode":
      return <Key icon={message ? "terminal-outline" : "chatbox-outline"} accessibilityLabel={message ? "Type directly" : "Write a message"} onPress={onMode} />;
    case "ctrl":
      return <Key label="ctrl" active={ctrl} onPress={onCtrl} />;
    case "keyboard":
      // Always in its slot so no key moves; the composer has its own keyboard.
      return <Key icon={keyboardOpen ? "chevron-down-outline" : "keypad-outline"} accessibilityLabel={keyboardOpen ? "Hide keyboard" : "Open keyboard"} disabled={message} onPress={onKeyboard} />;
    default: {
      const icon = ICONS[slot.key];
      const name = slot.key === "paste" ? "Paste" : slot.label;
      return <Key shapeOf={shapeOf} label={slot.label} icon={icon} accessibilityLabel={icon ? name : slot.spoken} tonal={slot.arrow} onPress={() => onKey(slot.key)} />;
    }
  }
}

const KEY_RADIUS = 14;
const KEY_ON_RADIUS = shape.small;
const CLUSTER_OUTER = shape.large;
const CLUSTER_INNER = 6;
const CLUSTER_GAP = 4;
/** Keys, the composer field and the send button are all this tall. */
const CONTROL = 48;

/** Pressed, a key's corners spring to about half: Material 3 Expressive's press morph. */
function pressedCorners([tl, tr, br, bl]: Corners): Corners {
  const half = (r: number) => Math.max(3, Math.round(r / 2));
  return [half(tl), half(tr), half(br), half(bl)];
}

/** A key of the bar: plain, tonal for arrows, primary and squared off when a toggle is on. */
function Key({ label = "", icon, onPress, active, tonal, disabled, shapeOf, accessibilityLabel }: {
  label?: string;
  icon?: IconName;
  onPress: () => void;
  active?: boolean;
  tonal?: boolean;
  disabled?: boolean;
  /** Corner radii, for keys in the arrow cluster. */
  shapeOf?: Corners;
  accessibilityLabel?: string;
}) {
  const colors = useColors();
  const styles = useStyles();
  const ink = active ? colors.onPrimary : tonal ? colors.onSecondaryContainer : colors.onSurface;
  const fill = active ? colors.primary : tonal ? colors.secondaryContainer : colors.surfaceContainerHighest;
  const rest = shapeOf ?? corners(active ? KEY_ON_RADIUS : KEY_RADIUS);
  return (
    <MorphPressable
      rest={rest}
      pressed={pressedCorners(rest)}
      ink={ink}
      onPress={onPress}
      disabled={disabled}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected: !!active }}
      style={styles.key}
      surface={[styles.keySurface, { backgroundColor: fill, opacity: disabled ? 0.38 : 1 }]}
    >
      {icon ? <Ionicons name={icon} size={20} color={ink} /> : <Text style={[styles.keyText, { color: ink }, !/[a-z\d]/i.test(label) && styles.keySymbol]}>{label}</Text>}
    </MorphPressable>
  );
}

/** The composer's 48px filled round send button, with a spinner while it sends. */
function SendButton({ busy, disabled, onPress }: { busy: boolean; disabled: boolean; onPress: () => void }) {
  const colors = useColors();
  const styles = useStyles();
  return (
    <MorphPressable
      rest={corners(CONTROL / 2)}
      pressed={corners(shape.medium)}
      ink={colors.onPrimary}
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityLabel="Send"
      accessibilityState={{ busy }}
      surface={[styles.send, { opacity: disabled && !busy ? 0.38 : 1 }]}
    >
      {busy ? <ActivityIndicator color={colors.onPrimary} /> : <Ionicons name="arrow-up" size={24} color={colors.onPrimary} />}
    </MorphPressable>
  );
}

const KEY_GAP = 6;

const useStyles = makeStyles((colors) => ({
  // Docked under the terminal, never over it.
  panel: {
    backgroundColor: colors.surfaceContainer,
    borderTopLeftRadius: shape.extraLarge,
    borderTopRightRadius: shape.extraLarge,
    paddingTop: space.md,
    paddingHorizontal: space.sm,
    paddingBottom: space.sm,
  },
  keys: { gap: KEY_GAP },
  keyRow: { flexDirection: "row", gap: KEY_GAP },
  cluster: { flex: 3, minWidth: 0, flexDirection: "row", gap: CLUSTER_GAP, marginLeft: KEY_GAP },
  key: { flex: 1, minWidth: 0 },
  keySurface: { height: CONTROL },
  keyText: { fontSize: 13, fontFamily: fonts.monoMedium, fontWeight: "normal" },
  // Symbol-only labels like ⇧⏎ fall back to a thin font that reads small at 13.
  keySymbol: { fontSize: 20 },
  composer: { flexDirection: "row", alignItems: "flex-end", gap: space.sm, paddingTop: space.md },
  field: {
    flex: 1,
    minHeight: CONTROL,
    justifyContent: "center",
    backgroundColor: colors.surfaceContainerLowest,
    borderRadius: CONTROL / 2,
    paddingHorizontal: 20,
    paddingVertical: space.md,
  },
  input: { ...typography.bodyLarge, maxHeight: 96, padding: 0, color: colors.onSurface },
  send: { width: CONTROL, height: CONTROL, backgroundColor: colors.primary },
  capture: { position: "absolute", left: 0, top: 0, width: 1, height: 1, opacity: 0, color: "transparent" },
}));
