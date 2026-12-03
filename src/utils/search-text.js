'use strict';

// Latin letters with no Unicode decomposition, so stripping marks leaves them as is.
const UNDECOMPOSED_LETTERS = { 'ł': 'l', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'ħ': 'h', 'ŧ': 't', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'þ': 'th', 'ı': 'i' };

/**
 * Case and accent folding for text search: "Nákup", "nakup", "NAKUP" and a
 * decomposed (NFD, as macOS writes file names) "Nákup" all become "nakup".
 * The FTS index folds its text and every query with it, because Lance's
 * asciiFolding maps only precomposed characters and leaves a combining mark
 * inside the grams. Substring filters elsewhere (paths, names, logs) fold both
 * sides with it to match the same way.
 */
export function foldSearchText(text) {
    return String(text).toLowerCase().normalize('NFKD').replace(/\p{M}+/gu, '')
        .replace(/[łøđðħŧßæœþı]/g, (c) => UNDECOMPOSED_LETTERS[c]);
}
