import React from "react";
import { Box, Text } from "ink";
import {
  EMPTY_BUFFER,
  backspace,
  deleteForward,
  deleteWordAfter,
  deleteWordBefore,
  insertText,
  killLine,
  moveLeft,
  moveLineEnd,
  moveLineStart,
  moveRight,
  moveWordLeft,
  moveWordRight,
} from "../../core/prompt-buffer";
import type { PromptBufferState } from "../../core/prompt-buffer";
import type { InputKey } from "../../hooks";
import { renderBufferWithCursor } from "../../core/render-buffer";

type Props = {
  state: PromptBufferState;
  focused: boolean;
  placeholder: string;
  width?: number;
};

export function SingleLineInput({ state, focused, placeholder, width = 64 }: Props): React.ReactElement {
  return (
    <Box borderStyle="single" borderColor={focused ? "cyanBright" : "gray"} paddingX={1} width={width}>
      {state.text ? (
        <Text color="white">{renderBufferWithCursor(state, focused)}</Text>
      ) : (
        <Text dimColor>{placeholder}</Text>
      )}
    </Box>
  );
}

/**
 * Apply one keystroke to the single-line input buffer.
 * Returns the next state, or `null` when the keystroke is not an edit
 * (e.g. option navigation or an unhandled escape sequence).
 */
export function applySingleLineEdit(state: PromptBufferState, input: string, key: InputKey): PromptBufferState | null {
  if ((key.ctrl || key.meta) && key.leftArrow) {
    return moveWordLeft(state);
  }
  if ((key.ctrl || key.meta) && key.rightArrow) {
    return moveWordRight(state);
  }
  if (key.leftArrow) {
    return moveLeft(state);
  }
  if (key.rightArrow) {
    return moveRight(state);
  }
  if (key.home) {
    return moveLineStart(state);
  }
  if (key.end) {
    return moveLineEnd(state);
  }
  if (key.ctrl && (input === "a" || input === "A")) {
    return moveLineStart(state);
  }
  if (key.ctrl && (input === "e" || input === "E")) {
    return moveLineEnd(state);
  }
  if (key.ctrl && (input === "b" || input === "B")) {
    return moveLeft(state);
  }
  if (key.ctrl && (input === "f" || input === "F")) {
    return moveRight(state);
  }
  if (key.meta && (input === "b" || input === "B")) {
    return moveWordLeft(state);
  }
  if (key.meta && (input === "f" || input === "F")) {
    return moveWordRight(state);
  }
  if (key.delete) {
    return deleteForward(state);
  }
  if (key.backspace) {
    return backspace(state);
  }
  if (key.ctrl && (input === "w" || input === "W")) {
    return deleteWordBefore(state);
  }
  if (key.ctrl && (input === "u" || input === "U")) {
    return { ...EMPTY_BUFFER };
  }
  if (key.ctrl && (input === "k" || input === "K")) {
    return killLine(state);
  }
  if (key.meta && (input === "d" || input === "D")) {
    return deleteWordAfter(state);
  }
  if (key.meta && (input === "\u007F" || input === "\b")) {
    return deleteWordBefore(state);
  }

  const isPlainText =
    input.length > 0 &&
    !key.ctrl &&
    !key.meta &&
    !key.tab &&
    !key.backspace &&
    !key.delete &&
    !key.return &&
    !key.escape &&
    !key.upArrow &&
    !key.downArrow &&
    !key.leftArrow &&
    !key.rightArrow &&
    !key.home &&
    !key.end &&
    !key.pageUp &&
    !key.pageDown &&
    !key.focusIn &&
    !key.focusOut &&
    !input.startsWith("\u001B");

  if (isPlainText) {
    return insertText(state, input.replace(/\r/g, ""));
  }

  return null;
}
