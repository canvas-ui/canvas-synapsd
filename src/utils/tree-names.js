'use strict';

/**
 * The name of a folder in a directory tree, as it is stored. A name is kept as
 * it is given, in any script and with its punctuation, so a folder dragged in
 * from a disk and one written back to a disk carry the same name. Replaced by
 * `_` is only what no path can carry:
 *   - `/` and `\`, the separators,
 *   - control characters,
 *   - `" * < > |`, which Windows and SMB refuse in a name,
 *   - `!` or `?` as the first character, where queries read a sigil.
 * Unicode is composed (NFC, so a name typed on macOS equals the same name typed
 * elsewhere), runs of whitespace become one space, and the name is trimmed.
 * `.` and `..` are not names.
 */
export function sanitizeTreeName(value) {
    const name = String(value ?? '')
        .normalize('NFC')
        // A lone surrogate is not text and cannot be written to a URL or a disk.
        .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[\\/"*<>|]|\p{Cc}/gu, '_')
        .replace(/^[!?]/, '_');
    return name === '' || name === '.' || name === '..' ? '_' : name;
}

/**
 * The name of a context layer: a folder name without `:`, which a context URL
 * (`workspace://a/b`) reserves. A folder projected into a context tree keeps
 * its name but for that character.
 */
export function sanitizeLayerName(value) {
    if (value === '/') return '/';
    return sanitizeTreeName(String(value ?? '').replace(/:/g, '_'));
}

/** Longest name of a folder or layer, in UTF-16 units (a file system allows 255 bytes). */
export const MAX_TREE_NAME_LENGTH = 255;
