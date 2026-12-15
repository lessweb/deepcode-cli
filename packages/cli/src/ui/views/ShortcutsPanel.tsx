import React from "react";
import { Box, Text } from "ink";
import { getClipboardPasteShortcutLabel } from "../../utils/clipboard-paste-shortcut";

const INDENT = 2;
const COLUMN_GAP = 3;

function layoutShortcuts(width: number, busy: boolean) {
  const shortcuts = [
    ["/", "Commands"],
    ["@", "Mention files"],
    ["shift+enter", "New line"],
    ["ctrl+j", "New line"],
    [getClipboardPasteShortcutLabel().toLowerCase(), "Paste image"],
    ["ctrl+g", "External editor"],
    ["ctrl+a", "Line start"],
    ["ctrl+e", "Line end"],
    ["ctrl+w", "Delete word"],
    ["ctrl+u", "Clear prompt"],
    ["ctrl+k", "Delete to end"],
    ["ctrl+y", "Copy prompt"],
    ["enter", busy ? "Queue message" : "Send message"],
    ["shift+tab", "Toggle plan mode"],
    ["ctrl+r", "Search history"],
    ["ctrl+d", "Exit (twice)"],
  ];

  function columns(count: number) {
    const rows = Math.ceil(shortcuts.length / count);
    return Array.from({ length: count }, (_, i) => {
      const items = shortcuts.slice(i * rows, (i + 1) * rows);
      const keyWidth = Math.max(...items.map(([key]) => key.length)) + 2;
      const columnWidth = keyWidth + Math.max(...items.map(([, description]) => description.length));
      return { items, keyWidth, columnWidth };
    });
  }

  for (const count of [3, 2]) {
    const layout = columns(count);
    const total = layout.reduce((sum, column) => sum + column.columnWidth, COLUMN_GAP * (count - 1));
    if (total <= width) return layout;
  }
  return columns(1);
}

export const ShortcutsPanel = React.memo(function ShortcutsPanel({ width, busy }: { width: number; busy: boolean }) {
  const available = Math.max(1, width - INDENT);
  const columns = layoutShortcuts(available, busy);
  return (
    <Box flexDirection="column" width={width} paddingLeft={INDENT}>
      <Box marginBottom={1}>
        <Text bold wrap="truncate-end">
          Keyboard shortcuts
        </Text>
      </Box>
      <Box gap={COLUMN_GAP}>
        {columns.map(({ items, keyWidth, columnWidth }) => (
          <Box key={items[0][0]} flexDirection="column" width={Math.min(available, columnWidth)}>
            {items.map(([key, description]) => (
              <Text key={key} wrap="truncate-end">
                {key.padEnd(keyWidth)}
                <Text dimColor>{description}</Text>
              </Text>
            ))}
          </Box>
        ))}
      </Box>
    </Box>
  );
});
