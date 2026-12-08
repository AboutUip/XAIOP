import { LINKS } from './links';

export type SdkEntry = {
  id: 'node' | 'java' | 'python' | 'go';
  label: string;
  version: string;
  install: string;
  code: string;
  registry: { label: string; href: string };
};

export const SDKS: SdkEntry[] = [
  {
    id: 'node',
    label: 'Node.js',
    version: '0.19.0',
    install: 'npm install @xuan0104/xaiop',
    code: `import { parseSync, encodeSync, XaiopStream } from "@xuan0104/xaiop";

parseSync(">\\na:1\\n");        // wire → { a: 1 }
encodeSync({ a: 1, b: 2 });   // JSON → wire, one "." phase per top-level key

const stream = new XaiopStream(url, { cover: false });
stream.onChunk((diff) => { /* that phase's JSON */ });
await stream.send({ transport: "http" });`,
    registry: { label: 'npm', href: LINKS.npm },
  },
  {
    id: 'java',
    label: 'Java',
    version: '0.19.0',
    install: `<dependency>
  <groupId>io.github.aboutuip</groupId>
  <artifactId>xaiop</artifactId>
  <version>0.19.0</version>
</dependency>`,
    code: `import io.xaiop.*;
import io.xaiop.stream.*;

Object json = Xaiop.parse(">\\n>meta\\nname:demo\\n");
String wire = Xaiop.encode(json);`,
    registry: {
      label: 'Maven Central',
      href: 'https://central.sonatype.com/artifact/io.github.aboutuip/xaiop',
    },
  },
  {
    id: 'python',
    label: 'Python',
    version: '0.19.0',
    install: 'pip install xaiop',
    code: `from xaiop import parse_sync, encode_sync

value = parse_sync(">\\na:1\\n")
wire = encode_sync({"a": 1, "b": 2})`,
    registry: { label: 'PyPI', href: 'https://pypi.org/project/xaiop/0.19.0/' },
  },
  {
    id: 'go',
    label: 'Go',
    version: '0.19.0',
    install: 'go get github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.19.0',
    code: `import "github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop"

v, err := xaiop.Parse(source)
wire, err := xaiop.Encode(v, xaiop.EncodeOptions{TrailingNewline: true})`,
    registry: {
      label: 'pkg.go.dev',
      href: 'https://pkg.go.dev/github.com/AboutUip/XAIOP/xaiop-sdk/go@v0.19.0',
    },
  },
];
