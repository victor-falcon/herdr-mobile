// xterm.js in a WebView, fed by a herdr-core attach stream. Acknowledges bytes
// only after xterm has drawn them, so a slow phone gets a repaint instead of
// an endless backlog.
import { forwardRef, memo, useEffect, useImperativeHandle, useRef, useState } from "react";
import * as Clipboard from "expo-clipboard";
import { Linking, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import { toBase64, utf8Encode } from "../hc/bytes";
import type { AttachStream, HcConnection } from "../hc/connection";
import { makeStyles, shape, space, terminalDisplay, typography, useColors, type Colors } from "../ui/theme";
import { rememberFitSize } from "./fit";
import { TERMINAL_HTML } from "./terminal-html.generated";

// GitHub Light's ANSI colors, dark enough to read on a light background.
// The dark scheme keeps xterm's own ANSI colors.
const LIGHT_ANSI = {
  black: "#24292f",
  red: "#cf222e",
  green: "#116329",
  yellow: "#4d2d00",
  blue: "#0969da",
  magenta: "#8250df",
  cyan: "#1b7c83",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#a40e26",
  brightGreen: "#1a7f37",
  brightYellow: "#633c01",
  brightBlue: "#218bff",
  brightMagenta: "#a475f9",
  brightCyan: "#3192aa",
  brightWhite: "#8c959f",
};

function terminalTheme(colors: Colors) {
  const base = { background: colors.bg, foreground: colors.onSurface, cursor: colors.onSurface };
  return !colors.dark ? { ...base, ...LIGHT_ANSI, cursorAccent: colors.bg, selectionBackground: "#0969da33" } : base;
}

export type TerminalMode = "fit" | "full";

type Props = {
  conn: HcConnection | null;
  address: string;
  cols: number;
  rows: number;
  /** Changes when a kept terminal restarts with a new program. */
  pid: number | null | undefined;
  mode: TerminalMode;
  fontSize: number;
  /** A tap on the terminal: the screen opens the keyboard. */
  onTap?: () => void;
  onSwipeBack?: () => void;
};

export type TerminalHandle = {
  /** Type raw bytes into the terminal. False when not attached. */
  write: (bytes: Uint8Array) => boolean;
  /** Whether the program asked for application cursor keys (arrows as ESC O A). */
  appCursor: () => boolean;
  /** Whether the program wants pastes wrapped (bracketed paste). */
  bracketedPaste: () => boolean;
  /** Back to the live screen, e.g. when typing after scrolling up. */
  scrollToBottom: () => void;
};

// Memoized: the screen around it re-renders on every fleet update, and the terminal need not.
export const TerminalView = memo(forwardRef<TerminalHandle, Props>(function TerminalView({ conn, address, cols, rows, pid, mode, fontSize, onTap, onSwipeBack }, ref) {
  const colors = useColors();
  const styles = useStyles();
  const web = useRef<WebView>(null);
  const [ready, setReady] = useState(false);
  const [fitSize, setFitSize] = useState<{ cols: number; rows: number } | null>(null);
  const fitRef = useRef(fitSize);
  fitRef.current = fitSize;
  const stream = useRef<AttachStream | null>(null);
  const [ended, setEnded] = useState<string | null>(null);
  const pending = useRef<Uint8Array[]>([]);
  const appCursor = useRef(false);
  const bracketed = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useImperativeHandle(ref, () => ({
    write: (bytes) => {
      if (!stream.current) return false;
      stream.current.write(bytes);
      return true;
    },
    appCursor: () => appCursor.current,
    bracketedPaste: () => bracketed.current,
    scrollToBottom: () => post({ type: "bottom" }),
  }));

  const post = (msg: object) =>
    web.current?.injectJavaScript(`window.hc && window.hc.receive(${JSON.stringify(msg)}); true;`);

  const flush = () => {
    timer.current = null;
    const chunks = pending.current;
    pending.current = [];
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const all = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.length;
    }
    if (total) post({ type: "write", data: toBase64(all) });
  };

  const queue = (bytes: Uint8Array) => {
    pending.current.push(bytes);
    if (!timer.current) timer.current = setTimeout(flush, 16);
  };

  useEffect(() => {
    if (!ready) return;
    post({ type: "mode", mode: mode === "fit" ? "fit" : "view", cols, rows });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, mode]);

  useEffect(() => {
    if (ready) post({ type: "theme", theme: terminalTheme(colors) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, colors]);

  useEffect(() => {
    if (ready) post({ type: "font", size: fontSize });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, fontSize]);

  useEffect(() => {
    if (mode !== "full") return;
    // Typing makes this viewer the one that sets the size: keep it the terminal's own.
    stream.current?.resize(cols, rows);
    if (ready) post({ type: "size", cols, rows });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cols, rows]);

  const haveFit = fitSize !== null;
  useEffect(() => {
    if (!ready || !conn) return;
    if (mode === "fit" && !fitRef.current) return;
    let cancelled = false;
    let mine: AttachStream | null = null;
    pending.current = [];
    post({ type: "reset" });
    setEnded(null);
    const size = mode === "fit" ? fitRef.current! : { cols, rows };
    conn
      .attach(
        { terminal: address, cols: size.cols, rows: size.rows, history: 2000, display: terminalDisplay(colors) },
        {
          onData: (bytes, s) => {
            if (cancelled) return;
            stream.current = s;
            queue(bytes);
          },
          onClose: (r) => {
            if (cancelled) return;
            stream.current = null;
            setEnded(r?.reason ? describe(r) : "closed");
          },
        },
      )
      .then(
        (s) => {
          mine = s;
          if (cancelled) s.close();
          else stream.current = s;
        },
        (e) => !cancelled && setEnded(e.message),
      );
    return () => {
      cancelled = true;
      mine?.close();
      stream.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // A new scheme attaches again, so the core answers color queries with it.
  }, [ready, conn, address, mode, haveFit, pid, colors]);

  const onMessage = (raw: string) => {
    const msg = JSON.parse(raw);
    if (msg.type === "ready") setReady(true);
    else if (msg.type === "written") stream.current?.ack(msg.bytes);
    else if (msg.type === "modes") {
      appCursor.current = !!msg.appCursor;
      bracketed.current = !!msg.bracketedPaste;
    }
    else if (msg.type === "tap") onTap?.();
    else if (msg.type === "link" && /^https?:\/\//i.test(msg.url)) Linking.openURL(msg.url).catch(() => {});
    else if (msg.type === "copy" && typeof msg.text === "string") Clipboard.setStringAsync(msg.text).catch(() => {});
    else if (msg.type === "back") onSwipeBack?.();
    else if (msg.type === "input") stream.current?.write(utf8Encode(msg.data));
    else if (msg.type === "size") {
      setFitSize({ cols: msg.cols, rows: msg.rows });
      if (mode === "fit") rememberFitSize({ cols: msg.cols, rows: msg.rows });
      if (mode === "fit") stream.current?.resize(msg.cols, msg.rows);
    }
  };

  return (
    <View style={styles.wrap}>
      <WebView
        ref={web}
        source={{ html: TERMINAL_HTML }}
        originWhitelist={["*"]}
        onMessage={(e) => onMessage(e.nativeEvent.data)}
        style={styles.web}
        setBuiltInZoomControls={mode === "full"}
        setDisplayZoomControls={false}
        overScrollMode="never"
        textZoom={100}
        keyboardDisplayRequiresUserAction
        hideKeyboardAccessoryView
        onContentProcessDidTerminate={() => setReady(false)}
      />
      {(!conn || ended) && (
        <View style={styles.notice} pointerEvents="none">
          <Text style={styles.noticeText}>{!conn ? "Reconnecting…" : ended}</Text>
        </View>
      )}
    </View>
  );
}));

function describe(r: { reason?: string; exit_code?: number | null }): string {
  if (r.reason === "exited") return `Exited${r.exit_code != null ? ` with code ${r.exit_code}` : ""}`;
  return r.reason ?? "closed";
}

const useStyles = makeStyles((colors) => ({
  wrap: { flex: 1, backgroundColor: colors.bg },
  web: { flex: 1, backgroundColor: colors.bg },
  notice: { position: "absolute", top: space.sm, alignSelf: "center", backgroundColor: colors.surfaceContainerHigh, borderRadius: shape.small, paddingHorizontal: space.lg, paddingVertical: 6 },
  noticeText: { ...typography.labelLarge, color: colors.onSurface },
}));
