// A terminal's screen and history as plain text, to select a piece of it with
// Android's own handles and copy or share it. The terminal itself keeps its
// touches for scrolling, zooming and moving the cursor.
import * as Clipboard from "expo-clipboard";
import { Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { fleet } from "../../src/fleet-store";
import { EmptyState } from "../../src/ui/EmptyState";
import { IconButton } from "../../src/ui/IconButton";
import { TopAppBar } from "../../src/ui/TopAppBar";
import { fonts, makeStyles, space, useColors } from "../../src/ui/theme";

/** How much history to show, as Copy output takes. */
const LINES = 1000;

export default function OutputScreen() {
  const styles = useStyles();
  const colors = useColors();
  const { key } = useLocalSearchParams<{ key: string }>();
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scroll = useRef<ScrollView>(null);

  useEffect(() => {
    const route = fleet.route(key);
    if (!route) return setError("This session's machine is offline.");
    route.conn
      .call("terminal.read", { terminal: route.address, lines: LINES })
      .then((r: { text?: unknown }) => {
        if (typeof r?.text !== "string") throw new Error("It gave no text.");
        setText(r.text.split("\n").map((l) => l.trimEnd()).join("\n").replace(/^\n+|\n+$/g, ""));
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [key]);

  return (
    <View style={styles.screen}>
      <Stack.Screen options={{ headerShown: false }} />
      <TopAppBar
        title="Select text"
        subtitle="Hold a word, then drag the handles"
        actions={text ? <IconButton icon="copy-outline" label="Copy all" onPress={() => void Clipboard.setStringAsync(text + "\n")} /> : null}
      />
      {error ? (
        <EmptyState icon="alert-circle-outline" title="Could not read it" text={error} />
      ) : text === null ? (
        <ActivityIndicator style={styles.loading} color={colors.primary} />
      ) : (
        <ScrollView ref={scroll} style={styles.screen} contentContainerStyle={styles.content} onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}>
          {/* The newest output is at the bottom, where the terminal shows it. */}
          <Text selectable style={styles.text}>
            {text}
          </Text>
        </ScrollView>
      )}
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: space.lg },
  loading: { marginTop: space.xl },
  text: { fontFamily: fonts.mono, fontSize: 13, lineHeight: 19, color: colors.onSurface },
}));
