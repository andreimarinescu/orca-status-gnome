import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import System from 'system';

import {
    OrcaClient, ProtocolError, RpcError, TransientError, UntrustedSocketError,
} from '../orcaClient.js';

if (!GLib.get_user_config_dir().startsWith(GLib.get_tmp_dir())) {
    printerr('run via test/run.sh: XDG_CONFIG_HOME must be a temp dir');
    System.exit(2);
}
const CONFIG = GLib.build_filenamev([GLib.get_user_config_dir(), 'orca']);
const RUNTIME_FILE = GLib.build_filenamev([CONFIG, 'orca-runtime.json']);
const SHIM_DIR = GLib.build_filenamev([CONFIG, 'linux-orca-cli-shim']);
const TOKEN = 'stub-token';
const AGENTS = [{state: 'working'}, {state: 'blocked'}];
const CLI_AGENTS = [{state: 'done'}];

GLib.mkdir_with_parents(SHIM_DIR, 0o700);
GLib.file_set_contents(GLib.build_filenamev([SHIM_DIR, 'orca']),
    `#!/bin/sh\necho '${JSON.stringify({ok: true, result: {agents: CLI_AGENTS}})}'\n`);
GLib.spawn_command_line_sync(`chmod 700 ${SHIM_DIR}/orca`);

const encoder = new TextEncoder();

class Stub {
    constructor(dir, name) {
        this.path = GLib.build_filenamev([dir, name]);
        this.requests = [];
        this.handler = (req, send) => send({id: req.id, ok: true, result: {agents: AGENTS}});
        this._service = new Gio.SocketService();
        this._service.add_address(Gio.UnixSocketAddress.new(this.path),
            Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, null);
        this._service.connect('incoming', (_s, conn) => {
            const input = new Gio.DataInputStream({base_stream: conn.get_input_stream()});
            input.read_line_async(GLib.PRIORITY_DEFAULT, null, (src, res) => {
                const [line] = src.read_line_finish_utf8(res);
                const req = JSON.parse(line);
                this.requests.push(req);
                const out = conn.get_output_stream();
                const raw = text => out.write_all(encoder.encode(text), null);
                const send = msg => raw(`${JSON.stringify(msg)}\n`);
                const close = () => conn.close(null);
                this.handler(req, send, raw, close);
            });
            return true;
        });
        this._service.start();
    }

    stop() {
        this._service.stop();
        GLib.unlink(this.path);
    }
}

function writeRuntime(endpoint) {
    GLib.file_set_contents(RUNTIME_FILE, JSON.stringify({
        authToken: TOKEN, pid: 1, transports: [{kind: 'unix', endpoint}],
    }));
}

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

async function rejects(promise, cls) {
    try {
        await promise;
    } catch (e) {
        assert(e instanceof cls, `expected ${cls.name}, got ${e.constructor.name}: ${e.message}`);
        return e;
    }
    throw new Error(`expected ${cls.name}, but it resolved`);
}

const stub = new Stub(CONFIG, 'stub.sock');
const client = () => new OrcaClient(new Gio.Cancellable());

const tests = {
    async 'agent.list over the socket'() {
        stub.handler = (req, send) => send({id: req.id, ok: true, result: {agents: AGENTS, truncated: true}});
        const c = client();
        const {agents, truncated} = await c.listAgents();
        assert(agents.length === 2 && truncated === true, 'agents/truncated passed through');
        assert(!c.inFallback, 'not in fallback');
        assert(stub.requests.at(-1).authToken === TOKEN, 'token sent');
    },

    async 'reply split across writes, after an unrelated line'() {
        stub.handler = (req, send, raw) => {
            send({id: 'someone-else', ok: true, result: {}});
            const line = JSON.stringify({id: req.id, ok: true, result: {agents: AGENTS}});
            raw(line.slice(0, 10));
            raw(`${line.slice(10)}\n`);
        };
        const {agents} = await client().listAgents();
        assert(agents.length === 2, 'reassembled reply');
    },

    async 'connection closed before reply is transient, no fallback'() {
        stub.handler = (_req, _send, _raw, close) => close();
        const c = client();
        await rejects(c.listAgents(), TransientError);
        assert(!c.inFallback, 'not in fallback');
    },

    async 'cut-off reply is transient, no fallback'() {
        stub.handler = (req, _send, raw, close) => {
            raw(`{"id":"${req.id}","ok":tr`);
            close();
        };
        const c = client();
        await rejects(c.listAgents(), TransientError);
        assert(!c.inFallback, 'not in fallback');
    },

    async 'complete non-JSON line falls back to the CLI'() {
        stub.handler = (_req, _send, raw) => raw('HTTP/1.1 400 nope\n');
        const c = client();
        const {agents} = await c.listAgents();
        assert(agents[0].state === 'done' && c.inFallback, 'CLI agents, in fallback');
    },

    async 'method_not_found falls back to the CLI'() {
        stub.handler = (req, send) => send({id: req.id, ok: false, error: {code: 'method_not_found'}});
        const c = client();
        const {agents} = await c.listAgents();
        assert(agents[0].state === 'done' && c.inFallback, 'CLI agents, in fallback');
    },

    async 'other RPC errors surface without fallback'() {
        stub.handler = (req, send) => send({id: req.id, ok: false, error: {code: 'unauthorized'}});
        const c = client();
        const e = await rejects(c.listAgents(), RpcError);
        assert(e.code === 'unauthorized' && !c.inFallback, 'rpc error, no fallback');
    },

    async 'stale cached endpoint reloads the runtime file'() {
        stub.handler = (req, send) => send({id: req.id, ok: true, result: {agents: AGENTS}});
        const c = client();
        await c.listAgents();
        c._runtime = {...c._runtime, endpoint: `${CONFIG}/gone.sock`};
        const {agents} = await c.listAgents();
        assert(agents.length === 2, 'recovered after reload');
    },

    async 'token is never sent to a socket in a shared directory'() {
        const shared = GLib.build_filenamev([CONFIG, 'shared']);
        GLib.mkdir_with_parents(shared, 0o755);
        GLib.spawn_command_line_sync(`chmod 755 ${shared}`);
        const planted = new Stub(shared, 'planted.sock');
        writeRuntime(planted.path);
        try {
            await rejects(client().listAgents(), UntrustedSocketError);
            assert(planted.requests.length === 0, 'planted listener got nothing');
        } finally {
            planted.stop();
            writeRuntime(stub.path);
        }
    },

    async 'focusPane resolves the pane then focuses its handle'() {
        stub.handler = (req, send) => {
            if (req.method === 'terminal.resolvePane')
                send({id: req.id, ok: true, result: {terminal: {handle: 'term_x'}}});
            else
                send({id: req.id, ok: true, result: {focus: {navigated: true}}});
        };
        const before = stub.requests.length;
        assert(await client().focusPane('tab:leaf', 'wt'), 'focused');
        const [resolve, focus] = stub.requests.slice(before);
        assert(resolve.params.paneKey === 'tab:leaf' && resolve.params.worktreeId === 'wt', 'resolve params');
        assert(focus.method === 'terminal.focus' && focus.params.terminal === 'term_x', 'focus params');
    },

    async 'cancellation rejects with CANCELLED'() {
        stub.handler = () => {};
        const cancellable = new Gio.Cancellable();
        const p = new OrcaClient(cancellable).listAgents();
        cancellable.cancel();
        const e = await rejects(p, GLib.Error);
        assert(e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED), 'cancelled');
    },
};

writeRuntime(stub.path);
const loop = new GLib.MainLoop(null, false);
let failed = 0;
(async () => {
    for (const [name, fn] of Object.entries(tests)) {
        try {
            await fn();
            print(`ok    ${name}`);
        } catch (e) {
            failed++;
            print(`FAIL  ${name}\n      ${e.message}`);
        }
    }
})().finally(() => {
    stub.stop();
    loop.quit();
});
loop.run();
print(failed ? `${failed} failed` : 'all passed');
System.exit(failed ? 1 : 0);
