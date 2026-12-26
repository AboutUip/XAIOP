# @xuan0104/xaiop

Official Node.js SDK for XAIOP protocol **0.8.0** (Frozen). Package **0.19.0** — TypeScript; entries `@xuan0104/xaiop` · `@xuan0104/xaiop/browser` · `@xuan0104/xaiop/core`.

**Docs (repo):** [API](https://github.com/AboutUip/XAIOP/blob/main/docs/sdk/nodejs/API.md) · [Notes](https://github.com/AboutUip/XAIOP/tree/main/docs/sdk/nodejs/notes) · [Behavioral contract](https://github.com/AboutUip/XAIOP/blob/main/docs/sdk/behavioral-contract.md) · [Protocol](https://github.com/AboutUip/XAIOP/tree/main/docs/protocol)

## Install

```bash
npm install @xuan0104/xaiop
```

Node.js ≥ 18.

```js
import { parseSync, XaiopWs } from "@xuan0104/xaiop";                 // Node (default)
import { parseSync, XaiopBrowserWs } from "@xuan0104/xaiop/browser"; // browser client subset
import { parseSync } from "@xuan0104/xaiop/core";                    // isomorphic wire core
```

## Quick start

```js
import { XaiopEngine, XaiopFragment } from "@xuan0104/xaiop";

const engine = new XaiopEngine();
const id = await engine.upload(`>
>meta
name:demo
`);
console.log(await engine.get(id));

const fragId = await engine.upload(`>meta
name:demo
`);
const frag = await engine.get(fragId);
console.log(frag instanceof XaiopFragment); // true
```

The SDK in this tree also offers [`XaiopSelector`](https://github.com/AboutUip/XAIOP/blob/main/docs/sdk/nodejs/API.md#xaiopselector) for phase subscriptions. Register paths before feeding the stream and opt into `operators: "data"` to skip conversion and storage of unselected payload in construction-only streams.

Full surface (stream · WS · types · Control Root · …): [docs/sdk/nodejs/API.md](https://github.com/AboutUip/XAIOP/blob/main/docs/sdk/nodejs/API.md).

## License

MIT — see [LICENSE](./LICENSE).
