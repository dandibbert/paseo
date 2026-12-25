import type { ComponentType } from "react";
import type { TerminalLocalFileLinkTarget } from "@/components/terminal-emulator-contract";
import type { OpenFileDisposition } from "@/workspace/file-open";

export interface EmbeddedTerminalPaneProps {
  serverId: string;
  cwd: string;
  terminalId: string;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  presentation?: "pane" | "embedded";
  onOpenFileExplorer: () => void;
  onOpenPath: (target: TerminalLocalFileLinkTarget, disposition: OpenFileDisposition) => void;
}

// Chat cards stay free of xterm: the app root provides the pane, which loads on first render.
// Importing the pane here, even lazily, puts xterm in every chat card's type graph.
let ProvidedPane: ComponentType<EmbeddedTerminalPaneProps> | null = null;

export function provideEmbeddedTerminalPane(pane: ComponentType<EmbeddedTerminalPaneProps>): void {
  ProvidedPane = pane;
}

export function EmbeddedTerminalPane(props: EmbeddedTerminalPaneProps) {
  if (!ProvidedPane) return null;
  return <ProvidedPane {...props} />;
}
