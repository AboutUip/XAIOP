# Syntax — Line Grammar, Protocol Package v0.8.0 (Frozen)

[English](syntax.md) · [简体中文](syntax.zh-CN.md)

| Field | Value |
| --- | --- |
| Document ID | `PROT-08-SYNTAX` |
| Status | **Frozen** |
| Version | 0.8.0 |
| Last updated | 2026-12-06 |
| Normative | **Normative** — line grammar |
| Depends on | `PROT-08-HIER`; sealed `PROT-SYNTAX`, `PROT-CONTENT` |
| Informs | Parsers and generators of protocol 0.8.0 |

Cursor results, path-segment identity, move rules, element addresses, and failure without rollback are normative in [hierarchy.md](hierarchy.md). This document decides what one line is.

---

## 1. Package

Protocol package **0.8.0** is the next package after **0.7.0 Frozen**. This directory does not rewrite [../protocol/syntax.md](../protocol/syntax.md) or any other file under [../protocol/](../protocol/). A line listed in §3 keeps the tree 0.7.0 Frozen gives it, except where §5 or [hierarchy.md](hierarchy.md) §4 adds an index segment or an element-address segment on `@`, `=`, `!`, and `&`.

The status of this document is **Frozen**. This seal adds no cursor operator.

---

## 2. Classifying one line

The classifier reads the whole line. A new operator has no leading or trailing whitespace around the production. The payload of `'addr value` begins after its one separator space and may contain spaces under Content rules.

Apply the first matching step.

1. The first character is `#`. The line is custom annotation transmission, as in 0.7.0.
2. The first character is `?`. Classify the line only by §6.
3. The line contains `:`. The line is Content (§4).
4. The first character is `+`, `~`, `^`, `%`, or `'`. The line is a §5 operator when the whole line matches that production. Any other spelling in this step is a syntax error.
5. The line is `>` + `'` + an address, the line contains no other `>`, and the line does not end with `-`, and the cursor is on an array. The line is the address-append operator in §5.
6. The line is a preserved 0.7.0 line (§3). A preserved line that 0.7.0 rejects is still a syntax error.

Step 4 does not fall through to step 6. A line that begins with `+`, `~`, `^`, `%`, or `'` and fails its production is a syntax error.

---

## 3. Preserved lines

| Line | Kind |
| --- | --- |
| `>` | Anonymous object, by the 0.7.0 cursor context |
| `>name` | Named child |
| `>name-` | Named array |
| `-` | Anonymous array |
| `<` | Pop one level |
| `<name` | Pop one level, then named child |
| `key:value` | Content property |
| `:value` | Content scalar |
| `.` | Reset the cursor to the root and leave broadcast |
| `=path` | Fuzzy locate |
| `@path` | Exact path from the root |
| `!path` | Broadcast path |
| `?2` | Index select. Classified by §6 |
| `?id:值` | Field predicate. Classified by §6 |
| `?*` | Broadcast over every element. Classified by §6 |
| `?*k:v` | Broadcast over matching elements. Classified by §6 |
| `&path` | Delete the deepest target. The cursor stays |
| bare `&` | Delete the current array element and land on that array |
| `#…` | Custom annotation transmission |

`>name-` remains the named-array line. `>'item-` ends with `-`, so step 5 does not take it. It stays `>name-` with name `'item`.

A line such as `>'item>more` contains another `>`. Step 5 does not take it. It keeps its 0.7.0 reading.

Path segments inside `=path`, `@path`, `!path`, and `&path` are split and identified by [hierarchy.md](hierarchy.md) §4. The separator inside those paths is a single `>`.

---

## 4. Lines that contain a colon

A line that contains `:` and does not begin with `?` is Content. The first `:` splits the key from the payload. Payload typing is the sealed 0.7.0 Content rules.

These lines are Content:

| Line | Result |
| --- | --- |
| `+2:x` | Key `+2`, payload `x` |
| `+count:1` | Key `+count`, payload typed from `1` |
| `~a:1` | Key `~a`, payload typed from `1` |
| `%a:1` | Key `%a`, payload typed from `1` |
| `:'item value` | The string `'item value`. The line binds no element address |
| `:'item` | The string `'item`. The line binds no element address |
| `'item:value` | Key `'item`, payload typed from `value` |

`:'item value` is the `:value` form. The value includes the leading `'`. The space after `:` is the sealed forced-string marker, and the value is the string `'item value`.

A colon does not bind an element address. The scalar address line is the colon-less production in §5.3.

---

## 5. Productions

```text
index        = "0" | "1"…"9" { "0"…"9" }
address      = one or more code points, as in §8
label        = one or more code points, and no U+003E
abs          = segment { ">" segment }
segment      = one or more code points, and no U+003E
insert       = "+" index [ "'" address ]
addr-append  = ">'" address
scalar-addr  = "'" address SP payload
move         = "~" abs ">>" abs
copy         = "^" abs ">>" abs
rename       = "%" label ">" label
```

`SP` is one U+0020. `payload` is the remainder of the line and may be empty of further graphic characters only when the sealed Content rules accept that payload. `abs` has no empty segment, no leading `>`, and no trailing `>`.

### 5.1 `+n` and `+n'addr`

The production is `insert`. `n` is the integer spelled by `index`. The length is the number of elements in the current array at the start of the line. The operator is legal when the cursor is on an array and `0 ≤ n ≤ length`. `n` equal to the length appends.

`+n` and `+n'addr` insert only an empty object at `n`. The inserted value is `{}`. The line does not insert a scalar. The line does not insert an array. On success the cursor enters that empty object.

`+02` has a leading zero. It does not match `index`. It is a syntax error.

```text
-
:a
:b
+1
```

The array is `["a", {}, "b"]`. The cursor is inside the new empty object.

### 5.2 `>'addr`

The production is `addr-append`, and only when all of the following hold:

- the cursor is on an array
- the line contains no `>` after the opening `>`
- the line does not end with `-`
- the text after `>'` is an address

The operator appends one empty object and binds the address. On success the cursor enters that object.

When the cursor is on an object, `>'item` is not this operator. It is the preserved named-child line. The key is `'item`.

When the cursor is on an array and the address is illegal, or this array already has that address, the line is a syntax error.

### 5.3 `'addr value`

The scalar address line is colon-less `'addr value`.

- The first character is `'`.
- The line contains no `:`.
- The address is the maximal address spelling that follows that `'`.
- Exactly one U+0020 follows the address.
- The payload is the exact remainder after that space.
- The payload is typed by the sealed 0.7.0 Content rules. The separator space is not part of the payload and is not a forced-string marker.

On success the line appends that scalar at the end of the array, binds the address, and leaves the cursor on the array.

The line is a syntax error when the cursor is not on an array, when that separator space is absent, or when the address is illegal or already present in this array.

```text
-
'item value
```

The array gains the string `value` at the end, with element address `item`. The cursor stays on the array. Materialized JSON is `["value"]` and has no address key.

```text
:'item value
```

This line is §4. The value is the string `'item value`. It binds no element address.

### 5.4 `%old>new`

The production is `rename`. Each side is one non-empty label and contains no `>`. The line contains exactly one `>`.

The operator renames `old` to `new` on the current object or fragment. The value at `new` is the same value `old` held. On success the cursor stays on that object or fragment and does not enter the renamed value.

The line is a syntax error when the cursor is not an object or a fragment, when `old` is absent, when `new` already exists, or when `new` is the same label as `old`.

---

## 6. The `?` line

A line whose first character is `?` is classified by this order and by no other order. The body is the remainder after `?`.

1. The body starts with `*`. The line is `?*` or `?*k:v`, as in 0.7.0.
2. The body contains `:`. The line is a field predicate. The key is the text before the first `:`, and that key may begin with `'`. The payload follows sealed Content typing. `?'id:value` selects the field `'id`. It is not an address selection.
3. The body is exactly `-1`. The line is `?-1`. One cursor enters the last element. The package admits this negative index and no other. `?-2`, `?-0`, and `?-01` are syntax errors. Any other negative body is a syntax error.
4. The body is an `index`. The line is the 0.7.0 index select. `?0` is index 0. `?01` is not an index.
5. The body is `index ".." index`. The line is the closed range `?a..b`. Both endpoints use the `index` production. `a == b` is still this line. A range does not combine with an address, a field predicate, or `*`.
6. The body begins with `'` and the remainder is an address. The line is `?'addr`.
7. Otherwise the line is a syntax error.

A body that contains `..` and does not match step 5 is a syntax error. It is not an address selection and it is not a key.

```text
-
:a
:b
:c
?-1
```

The cursor enters the last element.

`?-2`, `?-0`, and `?-01` do not match step 3 and do not match a later successful step. Each is a syntax error.

---

## 7. Move and copy: the `>>` separator

The move line is `move`. The copy line is `copy`. The separator between the two absolute paths is the two-character sequence `>>`. The line contains exactly one `>>`. Each side is an `abs` path from the document root. Each side is split on a single `>` only after that separator has been removed.

`~a>b` contains a single `>` and does not contain `>>`. It is a syntax error. `^a>b` is a syntax error for the same reason. `~a>>b>>c` contains two `>>` separators and is a syntax error. `~a>>>b` does not have two non-empty `abs` sides around one `>>` and is a syntax error.

```text
~src>n>>dst>k
```

This spelling is a move line. Its source path is `src>n`. Its destination path is `dst>k`.

```text
~src>n>dst>k
```

This spelling is a syntax error. The separator is `>>`.

When the destination's final segment is an object key and that key already exists, the line is a syntax error. The existing value is not overwritten.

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

`<` returns to the root, so `dst` is a sibling of `src`. `dst` already holds the key `k`. The move line is a syntax error and does not overwrite `k`.

A path that is not a move line and is not a copy line still rejects `>>`, an empty segment, and a leading or trailing `>`. That rejection is [hierarchy.md](hierarchy.md) §4.

The rest of the move and copy rules — source kinds, missing keys, the same-array index adjustment, subtree placement, and the cursor — are [hierarchy.md](hierarchy.md) §5 and §6.

---

## 8. Index spelling and address spelling

An `index` is `0`, or a digit from `1` through `9` followed by zero or more digits. It has no sign and no leading zero.

An address is a non-empty sequence of code points. Every code point is outside U+0000 through U+0020 inclusive. Every code point is outside this set:

`>` `<` `=` `!` `&` `:` `'` `?` `#` `@` `%` `+` `~` `^` `.`

The last code point is not `-`.

Uniqueness, parent identity, and the rule that materialized JSON has no address key are [hierarchy.md](hierarchy.md) §4 and §7.

---

## 9. Broadcast

While broadcast is active, a line of §5 or a `?` line of §6 is a syntax error. This includes `+`, `~`, `^`, `%`, `?-1`, `?a..b`, `?'addr`, and the preserved `?` selections. The sender writes `.` before such a line. `.` leaves broadcast.

After a successful `?a..b`, a bare `&` has the same effect as a bare `&` after `?*`: it deletes the selected elements from the highest index to the lowest, leaves broadcast, and lands on that array. `&path` stays legal relative to each cursor. It does not move the cursor and does not leave broadcast.

---

## 10. Pointers

| Need | Document |
| --- | --- |
| Which production a line is | §2–§7 |
| Cursor after success, and failure without rollback | [hierarchy.md](hierarchy.md) §2–§3 |
| Path segments, including `>>` outside move and copy | [hierarchy.md](hierarchy.md) §4 |
| Move rules | [hierarchy.md](hierarchy.md) §5 |
| Copy | [hierarchy.md](hierarchy.md) §6 |
| Addresses absent from JSON | [hierarchy.md](hierarchy.md) §7 |
| Sealed 0.7.0 grammar | [../protocol/syntax.md](../protocol/syntax.md) |
