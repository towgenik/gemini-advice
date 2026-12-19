#!/usr/bin/env python3
"""Check local links in repository Markdown without making network requests."""

from __future__ import annotations

import re
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent.parent

PRUNE_DIRS = {
    ".git",
    ".claude",
    ".idea",
    ".vscode",
    "node_modules",
    "vendor",
    "dist",
    "build",
    "coverage",
    ".venv",
    "__pycache__",
    ".web-ext-artifacts",
}

FENCE_RE = re.compile(r"^(?:[ \t]*>[ \t]?)*[ \t]*(`{3,}|~{3,})(.*)$")
QUOTE_PREFIX_RE = re.compile(r"^(?:[ \t]*>[ \t]?)*")
REFERENCE_RE = re.compile(r"^\s{0,3}\[([^\]]+)\]:\s*(<[^>\n]*>|\S+)")


def is_pruned(relative_path: Path) -> bool:
    parts = relative_path.parts
    if any(part in PRUNE_DIRS for part in parts[:-1]):
        return True
    return len(parts) >= 3 and parts[0] == "test" and parts[1] == "fixtures"


def markdown_files() -> list[Path]:
    files: list[Path] = []
    for path in sorted(ROOT.rglob("*.md")):
        if path.is_file() and not is_pruned(path.relative_to(ROOT)):
            files.append(path)
    return files


def opening_fence(line: str) -> tuple[str, int] | None:
    match = FENCE_RE.match(line)
    if not match:
        return None

    marker = match.group(1)
    info = match.group(2)
    if marker[0] == "`" and "`" in info:
        return None
    return marker[0], len(marker)


def is_closing_fence(line: str, fence: tuple[str, int]) -> bool:
    stripped = QUOTE_PREFIX_RE.sub("", line).strip()
    fence_char, fence_length = fence
    return len(stripped) >= fence_length and set(stripped) == {fence_char}


def text_segments(text: str) -> list[tuple[int, str]]:
    """Return (first line number, text) for runs outside fenced code blocks."""
    segments: list[tuple[int, str]] = []
    current: list[str] = []
    start_line = 1
    fence: tuple[str, int] | None = None

    for number, line in enumerate(text.splitlines(), start=1):
        if fence is not None:
            if is_closing_fence(line, fence):
                fence = None
            continue

        opening = opening_fence(line)
        if opening is not None:
            if current:
                segments.append((start_line, "\n".join(current)))
                current = []
            fence = opening
            continue

        if not current:
            start_line = number
        current.append(line)

    if current:
        segments.append((start_line, "\n".join(current)))

    return segments


def is_escaped(text: str, index: int) -> bool:
    backslashes = 0
    position = index - 1
    while position >= 0 and text[position] == "\\":
        backslashes += 1
        position -= 1
    return backslashes % 2 == 1


def mask_code_and_comments(text: str) -> str:
    """Blank out inline code spans and HTML comments, preserving newlines."""
    characters = list(text)
    length = len(text)

    def mask(start: int, end: int) -> None:
        for position in range(start, end):
            if characters[position] not in "\r\n":
                characters[position] = " "

    index = 0
    while index < length:
        character = text[index]

        if character == "`" and not is_escaped(text, index):
            run_end = index
            while run_end < length and text[run_end] == "`":
                run_end += 1
            run_length = run_end - index

            scan = run_end
            closing: int | None = None
            while scan < length:
                if text[scan] == "`":
                    candidate_end = scan
                    while candidate_end < length and text[candidate_end] == "`":
                        candidate_end += 1
                    if candidate_end - scan == run_length:
                        closing = candidate_end
                        break
                    scan = candidate_end
                else:
                    scan += 1

            if closing is not None:
                mask(index, closing)
                index = closing
            else:
                index = run_end
            continue

        if text.startswith("<!--", index) and not is_escaped(text, index):
            end = text.find("-->", index + 4)
            if end == -1:
                mask(index, length)
                break
            mask(index, end + 3)
            index = end + 3
            continue

        index += 1

    return "".join(characters)


def find_closing_bracket(text: str, opening: int, end: int) -> int | None:
    depth = 0
    index = opening

    while index < end:
        character = text[index]
        if character == "\\":
            index += 2
            continue
        if character == "[":
            depth += 1
        elif character == "]":
            depth -= 1
            if depth == 0:
                return index
        index += 1

    return None


def parse_inline_destination(text: str, open_paren: int, end: int) -> tuple[str, int] | None:
    index = open_paren + 1
    while index < end and text[index].isspace():
        index += 1
    if index >= end:
        return None

    if text[index] == ")":
        return "", index + 1

    if text[index] == "<":
        index += 1
        start = index
        while index < end:
            character = text[index]
            if character == "\\" and index + 1 < end:
                index += 2
                continue
            if character == ">":
                target = text[start:index]
                index += 1
                break
            if character in "\r\n":
                return None
            index += 1
        else:
            return None
    else:
        start = index
        depth = 0
        while index < end:
            character = text[index]
            if character == "\\" and index + 1 < end:
                index += 2
                continue
            if character.isspace():
                break
            if ord(character) < 0x20 or ord(character) == 0x7F:
                return None
            if character == "(":
                depth += 1
                index += 1
                continue
            if character == ")":
                if depth == 0:
                    break
                depth -= 1
                index += 1
                continue
            index += 1

        if depth != 0:
            return None
        target = text[start:index]
        if not target:
            return None

    while index < end and text[index].isspace():
        index += 1
    if index >= end:
        return None
    if text[index] == ")":
        return target, index + 1

    if text[index] in {'"', "'", "("}:
        opener = text[index]
        closer = ")" if opener == "(" else opener
        index += 1

        while index < end:
            character = text[index]
            if character == "\\" and index + 1 < end:
                index += 2
                continue
            if character == closer:
                index += 1
                break
            if opener == "(" and character == "(":
                return None
            index += 1
        else:
            return None

        while index < end and text[index].isspace():
            index += 1
        if index < end and text[index] == ")":
            return target, index + 1

    return None


def scan_inline_links(text: str, start: int, end: int, found: list[tuple[str, int]]) -> None:
    index = start

    while index < end:
        if text[index] == "[" and not is_escaped(text, index):
            closing = find_closing_bracket(text, index, end)
            if closing is not None and closing + 1 < end and text[closing + 1] == "(":
                parsed = parse_inline_destination(text, closing + 1, end)
                if parsed is not None:
                    target, link_end = parsed
                    found.append((target, index))
                    scan_inline_links(text, index + 1, closing, found)
                    index = link_end
                    continue
        index += 1


def normalize_target(raw_target: str) -> str:
    target = raw_target.strip()
    if target.startswith("<") and target.endswith(">"):
        target = target[1:-1].strip()
    return target


def unescape_markdown(value: str) -> str:
    result: list[str] = []
    index = 0
    while index < len(value):
        if value[index] == "\\" and index + 1 < len(value):
            result.append(value[index + 1])
            index += 2
        else:
            result.append(value[index])
            index += 1
    return "".join(result)


def check_target(
    document: Path,
    line_number: int,
    raw_target: str,
    errors: list[str],
) -> bool:
    """Validate one link target. Return True when it is a local path checked."""
    target = unescape_markdown(normalize_target(raw_target))
    if not target or target.startswith("#") or target.startswith("//"):
        return False

    parsed = urlsplit(target)
    if parsed.scheme:
        return False

    if target.startswith("/"):
        errors.append(
            f"{document.relative_to(ROOT)}:{line_number}: {target} "
            "(root-relative paths are not allowed; use a path relative to this document)"
        )
        return False

    path_part = unquote(parsed.path)
    if not path_part:
        return False

    resolved = (document.parent / path_part).resolve()
    try:
        resolved.relative_to(ROOT)
    except ValueError:
        errors.append(
            f"{document.relative_to(ROOT)}:{line_number}: {target} "
            "(target escapes the repository root)"
        )
        return False

    if not resolved.exists():
        errors.append(f"{document.relative_to(ROOT)}:{line_number}: {target} (target does not exist)")

    return True


def check_document(document: Path, errors: list[str]) -> int:
    checked_links = 0
    text = document.read_text(encoding="utf-8")

    for start_line, segment in text_segments(text):
        masked = mask_code_and_comments(segment)

        # Reference definitions own their whole line, including any title text
        # that happens to look like a Markdown link. Mask those lines before
        # scanning for inline links, and check their destinations separately.
        inline_characters = list(masked)
        references: list[tuple[int, str]] = []
        offset = 0

        for line_offset, line in enumerate(masked.split("\n")):
            reference = REFERENCE_RE.match(line)
            if reference and not reference.group(1).startswith("^"):
                references.append((start_line + line_offset, reference.group(2)))
                for position in range(offset, offset + len(line)):
                    if inline_characters[position] not in "\r\n":
                        inline_characters[position] = " "
            offset += len(line) + 1

        inline_text = "".join(inline_characters)
        found: list[tuple[str, int]] = []
        scan_inline_links(inline_text, 0, len(inline_text), found)

        for raw_target, index in found:
            line_number = start_line + inline_text.count("\n", 0, index)
            checked_links += int(check_target(document, line_number, raw_target, errors))

        for line_number, raw_target in references:
            checked_links += int(check_target(document, line_number, raw_target, errors))

    return checked_links


def main() -> int:
    documents = markdown_files()
    if not documents:
        print("no Markdown files found", file=sys.stderr)
        return 1

    errors: list[str] = []
    checked_links = 0

    for document in documents:
        checked_links += check_document(document, errors)

    if errors:
        for error in errors:
            print(error, file=sys.stderr)
        print(f"{len(errors)} broken local Markdown link(s)", file=sys.stderr)
        return 1

    print(f"checked {len(documents)} Markdown files and {checked_links} local links")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
