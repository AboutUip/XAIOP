# Hierarchy — Cursor, Paths, and Addresses, Protocol Package v0.8.0 (Frozen)

[English](hierarchy.md) · [简体中文](hierarchy.zh-CN.md)

| Field | Value |
| --- | --- |
| Document ID | `PROT-08-HIER` |
| Status | **Frozen** |
| Version | 0.8.0 |
| Last updated | 2026-12-06 |
| Normative | **Normative** |
| Depends on | `PROT-08-SYNTAX`; sealed `PROT-HIER` |
| Informs | Parsers of protocol 0.8.0 |

Line productions are normative in [syntax.md](syntax.md). This document is normative for the cursor after a line, for path segments, for move and copy, for element addresses, and for what a failure leaves in the tree.

Protocol package **0.8.0** is the next package after **0.7.0 Frozen**. This directory does not rewrite [../protocol/hierarchy.md](../protocol/hierarchy.md). The status of this document is **Frozen**. This seal adds no cursor operator.

---

## 1. Terms

The cursor is the single position that 0.7.0 calls the Cursor, or the broadcast set when a line has entered broadcast.

An index spelling is the `index` production in [syntax.md](syntax.md) §8. An address spelling is the address production in that same section.

An ordinary key is a path segment whose identity is a key. An element address is a path segment whose identity is an address bound to an array element. An array slot is a destination whose final segment is an index.

The length of an array is the number of elements it has at the moment the rule names.

---

## 2. Checks, and failure without rollback

A §3 operator finishes every check before its first write.

When a check fails, the line is a syntax error. The tree and the cursor are the tree and the cursor from the start of that line.

When the checks have passed and a later failure occurs, the protocol does not roll back the tree that line has already written. The protocol does not withdraw lines already accepted in the current phase. A broadcast Content line that has fanned out through some of its cursors is not repaired by an undo of that partial fan-out.

Replaying lines already accepted in the current phase is not protocol behavior. `popAndRetry` is not protocol behavior.

---

## 3. Cursor after success

| Line | Cursor after success |
| --- | --- |
| `+n`, `+n'addr` | Enters the new empty object |
| `>'addr` on an array, as the address-append operator | Enters the new object |
| `'addr value` | Stays on the array |
| `~src>>dst` | Stands on the value after the move |
| `^src>>dst` | Stands on the copy |
| `%old>new` | Stays on the current object or fragment |
| `?-1` | Enters the last element |
| `?a..b` | Broadcast. The current stack rests on index `a` |
| `?'addr` | Enters that element |

For move and for copy, the standing rule is:

- The value is an object or an array. The cursor enters that value.
- The value is a scalar in an array. The cursor stands on that scalar element.
- The value is a scalar on an object key. The cursor stands on the object that holds the key.

### 3.1 Insert an empty object

`+n` and `+n'addr` insert only an empty object. The inserted value is `{}`. They do not insert a scalar. They do not insert an array.

`n` has no leading zero. `0 ≤ n ≤ length`. `n` equal to the length appends. On success the cursor enters the new object.

The line is a syntax error when the cursor is not on an array, when `n` is outside that range, or when the address is empty, illegal, or already present in this array. Those are checks. A failed check writes nothing.

### 3.2 Append an addressed object

When [syntax.md](syntax.md) §5.2 selects the address-append operator, the line appends one empty object, binds the address, and enters that object.

When the cursor is not on an array, `>'item` is the key `'item`.

### 3.3 Append an addressed scalar

The scalar address line is colon-less `'addr value`, as in [syntax.md](syntax.md) §5.3. On success the cursor stays on the array.

`:'item value` is the string `'item value` and binds no element address. `:'item` is the string `'item`.

### 3.4 Rename

`%old>new` renames a key on the current object or fragment. The value is the same value. The cursor stays on that object or fragment and does not enter the renamed value.

The line is a syntax error when the cursor is not an object or a fragment, when `old` is absent, when `new` already exists, or when `new` and `old` are the same label. A failed check writes nothing and does not overwrite `new`.

### 3.5 Select

`?-1` requires a body that is exactly `-1`. It is the only negative index this package admits. One cursor enters the last element. An empty array is a syntax error. A cursor that is not on an array is a syntax error. `?-2`, `?-0`, and `?-01` are syntax errors.

`?a..b` selects the closed interval from `a` through `b`. Endpoint spelling matches an index: no sign and no leading zero. The line enters broadcast even when `a` equals `b`. Later lines fan out as they do after `?*`. The current stack rests on index `a`. The line is a syntax error when `a > b`, when an endpoint is out of range, when the array is empty, or when an endpoint has a sign or a leading zero. A range does not combine with an address, a field predicate, or `*`.

`?'addr` enters the element that holds that address. A missing address is a syntax error. An illegal address is a syntax error.

`?'id:value` is a field predicate on the key `'id`. The cursor result is the 0.7.0 field-predicate result. The line does not select an address.

While broadcast is active, `+`, `~`, `^`, `%`, and a new `?` selection (`?-1`, `?a..b`, `?'addr`) are syntax errors. A preserved `?` line is still a syntax error during broadcast, as in 0.7.0. The sender writes `.` first.

After `?a..b`, a bare `&` deletes the selected elements from the highest index to the lowest, leaves broadcast, and lands on that array. The same bare `&` after `?*` keeps its 0.7.0 effect. `&path` is resolved relative to each cursor. It does not move the cursor and does not leave broadcast.

---

## 4. Path segments

A path is split on each single U+003E `>` before any segment is identified. `>>`, an empty segment, and a leading or trailing `>` are illegal in that split. Move and copy are the exception: their one `>>` is the separator defined in [syntax.md](syntax.md) §7, and each side is then split on a single `>`. Empty segments on those sides stay illegal.

When symbol-key mode is on and a segment begins with U+001F, remove exactly one U+001F. The remainder is a key, including when the remainder begins with `?` or with `'`.

Otherwise a segment has one identity:

1. The whole segment is `?` plus an index spelling. It is an index. `?0` is index 0. `?01` is not an index.
2. The whole segment is `'` plus an address, and the parent value is already an array. It is an element address. When the parent value is an object or a fragment, the segment is the key spelled `'` plus that address text, as in 0.7.0.
3. The whole segment begins with `?` and is not a legal index. The line is a syntax error. The segment is not read again as a key. `?2x` and `?01` are this error. A path segment `?-1` is this error. The line operator `?-1` is not a path segment.
4. Every remaining segment is a key. A segment of digits is a key. `@orders>2` is the key `"2"`.

The parent value of an index is already an array. `@` does not create an element in order to satisfy an index, and `@` does not replace that array with `{}` in order to satisfy an index. For `@` and for `=`, an index that is out of range, or a parent value that is not an array, is a syntax error. `!` is a syntax error in those same cases and does not create a node.

For `&`, a parent value that is not an array, an index that is out of range, or an address that is absent, is a no-op. The cursor does not move. A token that is itself illegal is still a syntax error. A delete that would remove a node on the cursor chain is still a syntax error.

When a non-final segment holds an array and the next segment is an ordinary key, that array is replaced with `{}`, as in 0.7.0. When the next segment is an index or an element address, the array is not replaced.

`@`, `=`, and `!` do not create an element in order to satisfy an address segment. The lines that create a new address binding are only the three lines in §7.

An address is a non-empty sequence of code points, the same spelling as [syntax.md](syntax.md) §8. Every code point is outside U+0000 through U+0020 inclusive. Every code point is outside this set:

`>` `<` `=` `!` `&` `:` `'` `?` `#` `@` `%` `+` `~` `^` `.`

The last code point is not `-`. Inside one array the spelling is unique. Another array may use the same spelling. Comparison is the code-point sequence. It is case-sensitive. `01` and `1` are different addresses. After the element that holds an address is deleted, that array may bind the spelling again.

---

## 5. Move

The line `~src>>dst` moves a value. The separator is exactly one `>>`. A single `>` in `~a>b` is a syntax error. Both sides are absolute paths from the document root. The source may be a scalar, `null`, an object, or an array.

The following checks finish before the first write. Any failed check is a syntax error, and the tree and the cursor stay as they were at the start of the line.

1. The document root is an object or an array. A fragment root, and a document that has no root value yet, make the absolute path a syntax error. The line does not create a root.
2. The source path already locates a value.
3. No intermediate value is a scalar or `null`. The line does not replace that value with `{}`.
4. No intermediate value is an array whose next segment is an ordinary key. The line does not replace that array with `{}`. The same refusal applies when the root is an array and the first segment is an ordinary key.
5. The final segment of the source path is not an address. The final segment of the destination path is not an address.
6. When the final destination segment is an object key, that key does not already exist. The line does not overwrite an existing key.
7. The destination is not inside the source value. Moving a value into its own subtree is a syntax error.
8. When the source index `i` and the destination index `j` name slots of the same array, `j` is computed from the length before the move. `j == i` is a syntax error. `j == i + 1` is a syntax error.
9. When the source value itself has an element address and the destination is not an array slot, the line is a syntax error. When a different element of the destination array already holds that same address, the line is a syntax error. The spelling on the value being moved is not a conflict with itself.
10. A final index `j` satisfies `0 ≤ j ≤ length` on its array, using the length from before the move. A source index satisfies `0 ≤ i < length`.

After those checks pass, the line writes:

- Missing intermediate object keys on the destination are created as `{}`. Only object keys are created. An index is not created to fill a hole.
- The source value is taken from the source. The source location no longer holds it.
- When the final segment is an object key, the value is placed at that key.
- When the final segment is an index, the value is inserted at that index. The index may equal the length. The element that already occupied an in-range index is not overwritten; it shifts.
- On the same array, after the checks, detach index `i`, then insert at `j - 1` when `j > i`, and at `j` otherwise.
- The move carries the value's own element address. Addresses on elements of nested arrays stay on those elements.

The cursor then follows §3.

```text
>
>src
n:1
<
>dst
k:2
.
~src>n>>dst>k
```

`<` returns to the root, so `dst` is a sibling of `src`. The key `k` under `dst` already exists. The line is a syntax error and does not overwrite `k`. The tree at the start of the `~` line stays.

```text
~a>b
```

The separator is a single `>`. The line is a syntax error.

---

## 6. Copy

The line `^src>>dst` uses the move path shape, including exactly one `>>`. A single `>` in `^a>b` is a syntax error. The value placed is a deep copy. The cursor stands on the copy by the §3 standing rule.

Copy fails in every case where move fails, except that the destination may be a descendant of the source.

A structural deep copy makes a new value at every level. Objects, arrays, scalars, and `null` in the copy are new values. Every level of the copy has no element address. The source stays in place, including its element addresses. Copy does not allocate an element address.

---

## 7. Element addresses

An element address exists in parser memory. It is bound to the identity of an element. It is not a JSON key.

Materialized JSON does not contain this key. A snapshot does not contain it. Parsing that JSON again yields a document that does not contain it. There is no sibling key and no hidden field that stores the address in those results.

Insert, delete, and move change indices. They do not change which element an address points at. After an insert or a delete, `?'addr` still enters the same element when that element is still in the array. `.` does not clear addresses.

A new binding is created only at these three lines:

- `>'addr` when that line is the address-append operator on an array
- `+n'addr`
- colon-less `'addr value`

Move carries an existing binding. It does not create one. Copy places no element address. `@`, `=`, `!`, and `&` do not create one.

Deleting the element drops its binding. A later `?'addr` for that spelling is a syntax error while the spelling is unused. The same array may bind that spelling again on a later create. Another array may use the spelling while this array still uses it.

```text
-
>'item
id:1
<
+0
<
?'item
```

`>'item` appends an empty object, binds `item`, and enters it. `id:1` writes the field. `<` returns to the array. `+0` inserts a different empty object at index 0 and enters it. `<` returns to the array. `?'item` enters the object whose field is `id`. That object is now at index 1. Materialized JSON of the array before the later select is `[{}, {"id": 1}]` and contains no address key.

```text
-
'item value
```

The colon-less line appends the string `value` with address `item`. Materialized JSON is `["value"]`.

```text
:'item value
```

The value is the string `'item value`. The line creates no element address.
