# @ropean/proxy

A tiny local reverse-proxy: forward several ports to one backend port,
rewriting the `Host` header on every request to the original inbound port.

```
:3323 ┐
:3324 ├─→ [proxy] → :3320   (Host header rewritten to the inbound port)
:3325 ┘
```

This is useful for simulating a production reverse-proxy topology locally,
where a single backend process serves multiple "sites" and tells them apart
by the `Host` header.

## Install

```sh
pnpm add -D @ropean/proxy
```

### Run from source as a global command

To work on the CLI from a local clone and expose it as a global `proxy`
command (instead of installing the published package):

```sh
pnpm install
pnpm build
pnpm link --global
```

`pnpm link --global` builds a global symlink pointing at this package, so the
`bin` entry (`dist/proxy.js`) resolves as `proxy` on your `PATH` from any
directory. After editing `src/proxy.ts`, re-run `pnpm build` to pick up the
changes — no need to link again.

To remove the global link later:

```sh
pnpm uninstall --global @ropean/proxy
```

## Usage

```sh
pnpm proxy <targetPort> <listenPort> [listenPort...]
```

For example, to forward `:3323`, `:3324`, and `:3325` to a backend listening
on `:3320`:

```sh
pnpm proxy 3320 3323 3324 3325
```

Each request to `:3323` is forwarded to `:3320` with `http://localhost:3323`
(and likewise for `:3324` and `:3325`), so the backend can identify which
site the request was meant for. WebSocket upgrades (e.g. Vite HMR) are
forwarded the same way.

Run with no arguments in an interactive terminal to be prompted for the
target port and listen ports instead.

## License

MIT
