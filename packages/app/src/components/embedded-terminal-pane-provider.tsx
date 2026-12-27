import { View } from "react-native";
import { createLazyPanel } from "@/panels/lazy-panel";
import { provideEmbeddedTerminalPane } from "@/components/embedded-terminal-pane";

/** Lets chat cards render a terminal; the pane, and xterm with it, loads on first render. */
export function installEmbeddedTerminalPane(): void {
  const TerminalPane = createLazyPanel(
    async () => (await import("@/components/terminal-pane")).TerminalPane,
    <View />,
  );
  provideEmbeddedTerminalPane((props) => <TerminalPane {...props} />);
}
