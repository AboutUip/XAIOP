# Protocol Documents — XAIOP Protocol Package v0.8.0 (Frozen)

[English](README.md) · [简体中文](README.zh-CN.md)

| Field | Value |
| --- | --- |
| Document ID | `PROT-08-INDEX` |
| Status | **Frozen** |
| Version | 0.8.0 |
| Last updated | 2026-12-06 |
| Normative | **Normative** |

---

## 1. Package

Protocol package **0.8.0** is the next package after **0.7.0 Frozen**.

The sealed text of 0.7.0 stays in [../protocol/](../protocol/). This directory does not rewrite those files. Their meaning stays the meaning of 0.7.0 Frozen. Topics this package does not restate — Content typing, line endings, and streaming — keep that sealed meaning. See [../protocol/content.md](../protocol/content.md), [../protocol/boundary.md](../protocol/boundary.md), and [../protocol/streaming.md](../protocol/streaming.md).

The status of every document in this directory is **Frozen**. This seal adds no cursor operator. The cursor operators of 0.8.0 are the lines in §3 and §4. A further cursor operator belongs to a later protocol version.

An earlier SDK release numbered 0.8.0 implemented protocol 0.5.0. That SDK release is unrelated to protocol package 0.8.0.

This directory does not edit the bytes of `xaiop-sdk/conformance/fixtures/`. The wire of `parse_error.array.select.neg` in `core-wire/cases.json` stays `?-1`. A parser that implements protocol 0.8.0 must accept that line and materialize `{ "n": ["a"] }`. The proof that 0.7 rejects the line lives only in `judge07.mjs`. The 0.8.0 parser must not reject it. The line grammar is [syntax.md](syntax.md) §6.

---

## 2. Reading order

| Order | Document | Subject |
| --- | --- | --- |
| 1 | [syntax.md](syntax.md) | Line grammar |
| 2 | [hierarchy.md](hierarchy.md) | Cursor results, path segments, move rules, element addresses, failure without rollback |

Both documents are normative. [syntax.md](syntax.md) decides which line a spelling is. [hierarchy.md](hierarchy.md) decides the tree and the cursor.

---

## 3. Lines preserved from 0.7.0

These lines build the same tree as in 0.7.0 Frozen.

| Line | 0.8.0 |
| --- | --- |
| `>` | Same tree as 0.7.0 |
| `>name` | Same tree as 0.7.0 |
| `>name-` | Same tree as 0.7.0 |
| `-` | Same tree as 0.7.0 |
| `<` | Same tree as 0.7.0 |
| `<name` | Same tree as 0.7.0 |
| `key:value` | Same tree as 0.7.0 |
| `:value` | Same tree as 0.7.0 |
| `.` | Same tree as 0.7.0 |
| `=path` | Same tree as 0.7.0, then [hierarchy.md](hierarchy.md) §4 when a segment is an index or an element address |
| `@path` | Same tree as 0.7.0, then [hierarchy.md](hierarchy.md) §4 when a segment is an index or an element address |
| `!path` | Same tree as 0.7.0, then [hierarchy.md](hierarchy.md) §4 when a segment is an index or an element address |
| `?2` | Same tree as 0.7.0. `?0` is index 0. `?01` is illegal |
| `?id:值` | Same tree as 0.7.0. A field key may begin with `'` |
| `?*` | Same tree as 0.7.0 |
| `?*k:v` | Same tree as 0.7.0 |
| `&path` | Same tree as 0.7.0, then [hierarchy.md](hierarchy.md) §4 when a segment is an index or an element address |
| bare `&` on an array element | Same tree as 0.7.0 |
| a line whose first character is `#` | Same tree as 0.7.0. Custom annotation transmission |

### 3.1 Bytes that keep their 0.7.0 result

1. `@orders>2` is the key `"2"`. It is a key.
2. `+2:x`, `+count:1`, `~a:1`, and `%a:1` are Content lines.
3. When the cursor is on an object, `>'item` is the key `'item`.
4. `:'item value` is the string `'item value`. The line has no element address. `:'item`, with no space after the colon, is the string `'item`.

---

## 4. Operators added in 0.8.0

A spelling in this table is that operator when the line contains no `:` and the whole line matches. A line that contains `:` is Content, except a line that begins with `?`, which [syntax.md](syntax.md) §6 classifies. While broadcast is still active, `+`, `~`, `^`, `%`, and a new `?` selection are syntax errors. The sender writes `.` first.

Checks of these operators finish before the first write. The cursor column is the cursor after success. Full rules: [hierarchy.md](hierarchy.md).

| Line | Effect | Cursor after success | Error |
| --- | --- | --- | --- |
| `+n`, `+n'addr` | Insert only an empty object at index `n`. `n` starts at 0, has no leading zero, and satisfies `0 ≤ n ≤ length`. `n` equal to the length appends. The line does not insert a scalar and does not insert an array | Enter that empty object | Cursor is not on an array. `n` is out of range. The address is empty, illegal, or already present in this array |
| `>'addr` | Only when the cursor is already on an array, the line contains no further `>`, and the line does not end with `-`: append an empty object and bind the address | Enter that object | The address is illegal or already present in this array. When the cursor is not on an array, the line is a key |
| `'addr value` | The scalar address line has no colon. The line begins with `'`. Exactly one U+0020 follows the address. The remainder is a Content payload. Append that scalar at the end of the array and bind the address | Stay on the array | Cursor is not on an array. The separator space is absent. The address is illegal or already present. A line that contains `:` is Content whose key begins with `'` |
| `~src>>dst` | Move. Both sides are absolute paths from the document root. The separator is exactly one `>>`. Take the source value first. The source exists. Missing intermediate object keys are created as `{}`. A final object key must not already exist, and then receives the value. A final index inserts at that index, may equal the length, and does not overwrite the element | Stand on the value after the move. Enter an object or an array. A scalar in an array: stand on that element. A scalar on an object key: stand on the object that holds the key | [hierarchy.md](hierarchy.md) §5. A single `>` (`~a>b`) is a syntax error. An existing destination key is a syntax error |
| `^src>>dst` | Copy. The path shape matches move. The value placed is a deep copy | Stand on the copy, by the same cursor rules as move | The move errors, except the copy may lie in a descendant of the source |
| `%old>new` | Each side is one label and contains no `>`. The line contains exactly one `>`. Rename the key on the current object or fragment. The value is the same value | Stay on that object or fragment. Do not enter the renamed value | The cursor is not an object or a fragment. `old` is absent. `new` already exists or is the same label as `old` |
| `?-1` | One cursor enters the last element. The body is exactly `-1`. This is the only negative index the package admits | Enter that element | The array is empty. The cursor is not on an array |
| `?a..b` | Closed range. Endpoint rules match an index. `a == b` still enters broadcast. Fan-out matches `?*` | Broadcast. The current stack rests on index `a` | `a > b`. An endpoint is out of range. The array is empty. An endpoint has a sign or a leading zero |
| `?'addr` | One cursor enters the element with that address | Enter that element | The address is absent. The address is illegal |

`?` classification is a single order: a body that starts with `*` stays `?*` / `?*k:v`; otherwise a body that contains `:` is a field predicate and the key may begin with `'`; otherwise a body that is exactly `-1`; otherwise an index; otherwise `index..index`; otherwise a body that begins with `'` and whose remainder is an address; otherwise a syntax error. `?'id:value` selects the field `'id`.

A range does not combine with an address, a field predicate, or `*`. `?-2`, `?-0`, and `?-01` are syntax errors.

After `?a..b`, a bare `&` matches `?*`: delete the selected elements from the highest index to the lowest, leave broadcast, and land on that array. `&path` stays relative to each cursor, does not move the cursor, and does not leave broadcast.

---

## 5. Element addresses

An element address lives in parser memory and is bound to the identity of an element. Materialized JSON does not contain that key. A snapshot does not contain it. A document parsed again from that JSON does not contain it.

Insert, delete, and move change indices. They do not change which element an address points at. `.` does not clear addresses.

A new binding is created only by an array-cursor `>'addr`, by `+n'addr`, and by the colon-less line `'addr value`.

Address spelling, uniqueness, and reuse: [hierarchy.md](hierarchy.md) §4 and §7.

---

## 6. The set closes at seal

The lines in §3 and §4 are the cursor operators of this package. Sealing 0.8.0 does not add a cursor operator.

These bounds are part of that set:

- `+n` and `+n'addr` insert only an empty object.
- The only negative index admitted is `?-1`.
- `?a..b` does not combine with an address, a field predicate, or `*`.
- When the destination object key already exists, move and copy are syntax errors and do not overwrite that key.
- `:'item value` is the string `'item value` and binds no element address.
- After the checks of a §4 operator have passed, a later failure does not roll back the tree that line has written, and does not withdraw lines already accepted in the current phase.

---

## 7. Document IDs

| ID | Path |
| --- | --- |
| `PROT-08-INDEX` | [README.md](README.md) |
| `PROT-08-SYNTAX` | [syntax.md](syntax.md) |
| `PROT-08-HIER` | [hierarchy.md](hierarchy.md) |
