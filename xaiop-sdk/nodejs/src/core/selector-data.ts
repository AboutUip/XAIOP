import { setJsonKey } from "./clone.js";
import { decodeWireLabel } from "./label-escape.js";
import { assertName, parseValue, pathHasTypedSegment, splitPathSegments, XaiopSyntaxError } from "./parse.js";
import { XaiopSelectorError } from "./selector-error.js";

export type SelectorSegment = string | number;

/** For each path, keep both exact demand and demand anywhere below it. */
export interface SelectorPlan {
  direct: number;
  active: number;
  children: Map<SelectorSegment, SelectorPlan>;
  singleKey?: string;
}

type Scalar = null | boolean | number | string;
type Entry = Container | Scalar;
type ContainerKind = "object" | "array";
interface ObjectContainer {
  kind: "object";
  plan?: SelectorPlan;
  fields: Record<string, Entry>;
  mayHaveOtherContainers: boolean;
}

interface ArrayContainer {
  kind: "array";
  plan?: SelectorPlan;
  items?: Entry[] | Map<number, Entry>;
  length: number;
}

type Container = ObjectContainer | ArrayContainer;

interface Frame {
  node?: Container;
  kind: ContainerKind;
  covered: boolean; // An active subscription wants this whole subtree.
}

function container(kind: ContainerKind, plan: SelectorPlan | undefined, covered: boolean): Container {
  if (kind === "object") return { kind, plan, fields: {}, mayHaveOtherContainers: false };
  return { kind, plan, items: covered || plan?.direct ? [] : undefined, length: 0 };
}

function isContainer(entry: Entry | undefined): entry is Container {
  return entry !== null && typeof entry === "object";
}

function getField(node: ObjectContainer, key: string): Entry | undefined {
  return Object.hasOwn(node.fields, key) ? node.fields[key] : undefined;
}

function getItem(node: ArrayContainer, index: number): Entry | undefined {
  const items = node.items;
  return Array.isArray(items) ? items[index] : items?.get(index);
}

function getEntry(node: Container, part: SelectorSegment): Entry | undefined {
  if (node.kind === "array") return typeof part === "number" ? getItem(node, part) : undefined;
  return typeof part === "string" ? getField(node, part) : undefined;
}

function setItem(node: ArrayContainer, index: number, entry: Entry): void {
  const items = node.items;
  if (Array.isArray(items)) items[index] = entry;
  else (items ?? (node.items = new Map<number, Entry>())).set(index, entry);
}

function snapshot(entry: Entry): unknown {
  if (!isContainer(entry)) return entry;
  if (entry.kind === "array") {
    // A whole-array subscription has kept every slot from creation. Sparse
    // arrays are accessed by path, never handed out as a partial snapshot.
    const items = entry.items as Entry[];
    const out = new Array(items.length);
    for (let index = 0; index < items.length; index++) out[index] = snapshot(items[index]);
    return out;
  }
  const out: Record<string, unknown> = {};
  const fields = entry.fields;
  for (const key of Object.keys(fields)) setJsonKey(out, key, snapshot(fields[key]));
  return out;
}

/** Drop payloads after a first-value subscription ends, preserving named container shape. */
function prune(node: Container): void {
  if (node.plan?.direct) return;
  if (node.kind === "array") {
    let keep: Map<number, Entry> | undefined;
    if (node.plan?.active) {
      // As a whole-array subscription retires, only visit still-subscribed indexes.
      for (const [index, demand] of node.plan.children) {
        if (typeof index !== "number" || !demand.active) continue;
        const entry = getItem(node, index);
        if (isContainer(entry)) prune(entry);
        else if (entry === undefined || !demand.direct) continue;
        (keep ??= new Map()).set(index, entry);
      }
    }
    node.items = keep;
    return;
  }
  for (const key of Object.keys(node.fields)) {
    const entry = node.fields[key];
    if (isContainer(entry)) prune(entry);
    else if (!node.plan?.children.get(key)?.direct) delete node.fields[key];
  }
}

/** Strict construction subset. A skipped array slot needs a count, not a placeholder. */
export class SelectorData {
  #root?: Container;
  #fragment = false;
  #stack: Frame[] = [];
  #depth = 0;
  #target?: Container;
  #key: SelectorSegment = "";

  constructor(private readonly plan: SelectorPlan, private readonly symbolKeys: boolean) {}

  read(path: readonly SelectorSegment[]): unknown {
    if (!this.#root) return path.length === 0 ? {} : undefined;
    let entry: Entry | undefined = this.#root;
    for (const part of path) {
      if (!isContainer(entry)) return undefined;
      entry = getEntry(entry, part);
    }
    return entry === undefined ? undefined : snapshot(entry);
  }

  release(path: readonly SelectorSegment[]): void {
    let node = this.#root;
    if (!node) return;
    for (const part of path) {
      if (node.plan?.direct) return;
      if (node.kind === "array" && Array.isArray(node.items)) {
        prune(node);
        return;
      }
      const entry = getEntry(node, part);
      if (entry === undefined) return;
      const demand = node.plan?.children.get(part);
      if ((node.kind === "array" && !demand?.active) || (!isContainer(entry) && !demand?.direct)) {
        if (node.kind === "array") (node.items as Map<number, Entry>).delete(part as number);
        else delete node.fields[part];
        return;
      }
      if (!isContainer(entry)) return;
      node = entry;
    }
    prune(node);
  }

  beginContent(text: string, start: number, end: number, line: number): boolean {
    if (!this.#root) this.#openRoot("object", true);
    const frame = this.#stack[this.#depth - 1];
    let { node, covered } = frame;
    // A leading U+001F decodes away, including when it is the whole wire key.
    if (this.symbolKeys && start < end && text.charCodeAt(start) === 31) start++;
    const scalar = start === end;
    if (scalar && frame.kind === "object") {
      throw new XaiopSyntaxError(":value scalar Content is only valid at array level", { line });
    }
    if (!node) return false;
    let key: SelectorSegment;
    if (node.kind === "array") {
      const index = node.length++;
      const plan = node.plan?.children.get(index);
      if (!covered && !plan?.active) return false;
      if (scalar) {
        key = index;
      } else {
        const object = container("object", plan, covered);
        setItem(node, index, object);
        node = object;
        covered ||= !!plan?.direct;
        key = text.slice(start, end);
      }
    } else {
      const singleKey = covered ? undefined : node.plan?.singleKey;
      if (singleKey !== undefined && singleKey.length === end - start && text.startsWith(singleKey, start)) {
        key = singleKey;
      } else {
        // Off-path named containers may need their shape erased on scalar overwrite.
        if (!covered && !node.mayHaveOtherContainers && (singleKey !== undefined || !node.plan?.active)) return false;
        key = text.slice(start, end);
      }
    }
    if (!covered && !node.plan?.children.get(key)?.direct) {
      // A scalar replaces the old container even if only its descendants were subscribed.
      if (node.kind === "object") delete node.fields[key];
      return false;
    }
    this.#target = node;
    this.#key = key;
    return true;
  }

  endContent(body: string, line: number): void {
    const value = parseValue(body, line) as Scalar;
    if (this.#target.kind === "array") setItem(this.#target, this.#key as number, value);
    else setJsonKey(this.#target.fields, this.#key as string, value);
    this.#target = undefined;
    this.#key = "";
  }

  reset(): void {
    while (this.#depth > 0) this.#popFrame();
    if (this.#root) this.#enter(this.#root.kind, this.#root, false);
  }

  structure(text: string, line: number): void {
    const head = text[0];
    if (head === "<") {
      if (text.length === 1) {
        this.pop(line);
      } else {
        const name = decodeWireLabel(text.slice(1), this.symbolKeys);
        assertName(name, line, this.symbolKeys);
        this.pop(line);
        this.#named(name, "object", line);
      }
      return;
    }
    if (head === "@") {
      const path = text.slice(1);
      if (pathHasTypedSegment(path, this.symbolKeys)) this.#unsupported("typed @ path", line);
      const keys = splitPathSegments(path, line, "@", this.symbolKeys);
      if (!this.#root) this.#openRoot("object", false);
      this.reset();
      for (let i = 0; i < keys.length; i++) {
        // @ to a final array re-enters it; an intermediate array becomes an object.
        const parent = this.#stack[this.#depth - 1].node;
        const existing = i === keys.length - 1 && parent.kind === "object" ? getField(parent, keys[i]) : undefined;
        this.#named(keys[i], isContainer(existing) ? existing.kind : "object", line);
      }
      return;
    }
    if (text === ">" || text === "-") {
      this.anonymous(text === ">" ? "object" : "array", line);
      return;
    }
    if (head === ">") {
      const array = text.length > 2 && text.endsWith("-");
      const wireName = text.slice(1, array ? -1 : undefined);
      const parts = array ? [wireName] : wireName.split(">");
      if (!array && parts.length === 1 && wireName.startsWith("'") && this.#stack[this.#depth - 1]?.kind === "array") {
        this.#unsupported("addressed >", line);
      }
      const keys = parts.map((part) => decodeWireLabel(part, this.symbolKeys));
      for (const key of keys) assertName(key, line, this.symbolKeys);
      for (const key of keys) this.#named(key, array ? "array" : "object", line);
      return;
    }
    if ("=!?&+~^%'".includes(head)) this.#unsupported(head, line);
    throw new XaiopSyntaxError(`Bare Label or unknown line form: ${JSON.stringify(text)}`, { line });
  }

  #openRoot(kind: ContainerKind, fragment: boolean): void {
    this.#root = container(kind, this.plan, false);
    this.#fragment = fragment;
    this.reset();
  }

  pop(line: number): void {
    if (this.#depth <= 1) throw new XaiopSyntaxError("< at Root is illegal", { line });
    this.#popFrame();
  }

  #popFrame(): void {
    this.#stack[--this.#depth].node = undefined;
  }

  #enter(kind: ContainerKind, node: Container | undefined, covered: boolean): void {
    const index = this.#depth++;
    const frame = this.#stack[index] ??= { kind, node, covered: false };
    frame.kind = kind;
    frame.node = node;
    frame.covered = covered || !!node?.plan?.direct;
  }

  #named(key: string, kind: ContainerKind, line: number): void {
    if (!this.#root) this.#openRoot("object", true);
    const frame = this.#stack[this.#depth - 1];
    const { node, covered } = frame;
    if (frame.kind === "array") {
      throw new XaiopSyntaxError("cannot enter a named child from an array Cursor", { line });
    }
    if (!node) {
      this.#enter(kind, undefined, false);
      return;
    }
    const object = node as ObjectContainer;
    const existing = getField(object, key);
    if (isContainer(existing) && existing.kind === kind) {
      this.#enter(kind, existing, covered);
    } else {
      const child = container(kind, object.plan?.children.get(key), covered);
      setJsonKey(object.fields, key, child);
      if (key !== object.plan?.singleKey) object.mayHaveOtherContainers = true;
      this.#enter(kind, child, covered);
    }
  }

  anonymous(kind: ContainerKind, line: number): void {
    if (!this.#root) {
      this.#openRoot(kind, false);
      return;
    }
    const frame = this.#stack[this.#depth - 1];
    const { node, covered } = frame;
    if (this.#fragment || (frame.kind === "object" && kind === "array")) {
      throw new XaiopSyntaxError(`cannot open anonymous ${kind} at this Cursor`, { line });
    }
    if (frame.kind === "array") {
      // Plain @ cannot revisit an array index. An unselected slot only needs
      // transient cursor shape; its parent still advances the real index.
      let child: Container | undefined;
      if (node?.kind === "array") {
        const index = node.length++;
        const plan = node.plan?.children.get(index);
        if (covered || plan?.active) {
          child = container(kind, plan, covered);
          setItem(node, index, child);
        }
      }
      this.#enter(kind, child, covered);
    }
  }

  #unsupported(operator: string, line: number): never {
    throw new XaiopSelectorError("unsupported-operator", `${operator} requires operators: "all"`, { line });
  }
}
