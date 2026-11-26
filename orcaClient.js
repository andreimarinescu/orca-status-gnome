import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

Gio._promisify(Gio.File.prototype, 'load_contents_async');
Gio._promisify(Gio.File.prototype, 'query_info_async');
Gio._promisify(Gio.SocketClient.prototype, 'connect_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_all_async');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async');
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const CONFIG_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), 'orca']);
const RUNTIME_FILE = GLib.build_filenamev([CONFIG_DIR, 'orca-runtime.json']);
// Never resolve `orca` via PATH: /usr/bin/orca is the GNOME screen reader.
const CLI_SHIM = GLib.build_filenamev([CONFIG_DIR, 'linux-orca-cli-shim', 'orca']);

const IO_TIMEOUT_S = 5;
const CLI_TIMEOUT_S = 15;
const FALLBACK_MS = 5 * 60 * 1000;
const CHUNK_BYTES = 64 * 1024;
const NEWLINE = 10;

export class ProtocolError extends Error {}
export class TransientError extends Error {}
export class UntrustedSocketError extends Error {}

export class RpcError extends Error {
    constructor(code, message) {
        super(message ?? code ?? 'rpc error');
        this.code = code;
    }
}

export function isCancelled(e) {
    return e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

function isRetryable(e) {
    return e instanceof TransientError || (e instanceof GLib.Error && !isCancelled(e));
}

function isProtocolMismatch(e) {
    return e instanceof ProtocolError || (e instanceof RpcError && e.code === 'method_not_found');
}

function concat(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
}

export class OrcaClient {
    constructor(cancellable) {
        this._cancellable = cancellable;
        this._runtime = null;
        this._seq = 0;
        this._fallbackUntil = 0;
    }

    get pid() {
        return this._runtime?.pid ?? 0;
    }

    get inFallback() {
        return this._fallbackUntil > Date.now();
    }

    async listAgents() {
        if (this.inFallback)
            return this._listAgentsViaCli();
        try {
            const result = await this.call('agent.list', {});
            if (!Array.isArray(result?.agents))
                throw new ProtocolError('agent.list returned an unexpected shape');
            return {agents: result.agents, truncated: !!result.truncated};
        } catch (e) {
            if (!isProtocolMismatch(e))
                throw e;
            console.warn(`[orca-status] socket protocol mismatch (${e.message}); using the CLI for 5 min`);
            this._fallbackUntil = Date.now() + FALLBACK_MS;
            return this._listAgentsViaCli();
        }
    }

    async focusPane(paneKey, worktreeId) {
        const {terminal} = await this.call('terminal.resolvePane',
            worktreeId ? {paneKey, worktreeId} : {paneKey});
        if (!terminal?.handle)
            return false;
        await this.call('terminal.focus', {terminal: terminal.handle, navigation: 'host'});
        return true;
    }

    async call(method, params = {}) {
        let rt = this._runtime;
        try {
            if (rt) {
                try {
                    return await this._send(rt, method, params);
                } catch (e) {
                    if (!isRetryable(e))
                        throw e;
                }
            }
            rt = await this._loadRuntime();
            return await this._send(rt, method, params);
        } catch (e) {
            if (this._runtime === rt)
                this._runtime = null;
            throw e;
        }
    }

    async _loadRuntime() {
        const [contents] = await Gio.File.new_for_path(RUNTIME_FILE)
            .load_contents_async(this._cancellable);
        const meta = JSON.parse(new TextDecoder().decode(contents));
        const unix = meta.transports?.find(t => t.kind === 'unix');
        if (!unix?.endpoint || !meta.authToken)
            throw new ProtocolError('orca-runtime.json has no unix transport');
        await this._checkSocketDir(unix.endpoint);
        this._runtime = {endpoint: unix.endpoint, token: meta.authToken, pid: meta.pid};
        return this._runtime;
    }

    async _checkSocketDir(endpoint) {
        const info = await Gio.File.new_for_path(endpoint).get_parent().query_info_async(
            'unix::uid,unix::mode', Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, this._cancellable);
        const ownUid = new Gio.Credentials().get_unix_user();
        if (info.get_attribute_uint32('unix::uid') !== ownUid ||
            (info.get_attribute_uint32('unix::mode') & 0o077) !== 0)
            throw new UntrustedSocketError(`refusing to send the token: ${endpoint} is not in a private directory`);
    }

    async _send(rt, method, params) {
        const id = `orca-status-${++this._seq}`;
        const client = new Gio.SocketClient({timeout: IO_TIMEOUT_S});
        const conn = await client.connect_async(
            Gio.UnixSocketAddress.new(rt.endpoint), this._cancellable);
        try {
            const line = `${JSON.stringify({id, authToken: rt.token, method, params})}\n`;
            await conn.get_output_stream().write_all_async(
                new TextEncoder().encode(line), GLib.PRIORITY_DEFAULT, this._cancellable);
            return await this._readReply(conn.get_input_stream(), id, method);
        } finally {
            try {
                conn.close(null);
            } catch {}
        }
    }

    async _readReply(stream, id, method) {
        const decoder = new TextDecoder();
        let buf = new Uint8Array(0);
        for (;;) {
            let nl;
            while ((nl = buf.indexOf(NEWLINE)) !== -1) {
                const text = decoder.decode(buf.subarray(0, nl));
                buf = buf.slice(nl + 1);
                let msg;
                try {
                    msg = JSON.parse(text);
                } catch {
                    throw new ProtocolError(`${method}: non-JSON reply`);
                }
                if (msg?.id !== id)
                    continue;
                if (!msg.ok)
                    throw new RpcError(msg.error?.code, msg.error?.message);
                return msg.result;
            }
            const chunk = await stream.read_bytes_async(CHUNK_BYTES, GLib.PRIORITY_DEFAULT, this._cancellable);
            if (chunk.get_size() === 0) {
                throw new TransientError(buf.length
                    ? `${method}: reply cut off`
                    : `${method}: connection closed before reply`);
            }
            buf = concat(buf, chunk.toArray());
        }
    }

    async _listAgentsViaCli() {
        const proc = Gio.Subprocess.new([CLI_SHIM, 'agent', 'list', '--json'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        let timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, CLI_TIMEOUT_S, () => {
            timer = 0;
            proc.force_exit();
            return GLib.SOURCE_REMOVE;
        });
        let stdout;
        try {
            [stdout] = await proc.communicate_utf8_async(null, this._cancellable);
        } catch (e) {
            proc.force_exit();
            throw e;
        } finally {
            if (timer)
                GLib.source_remove(timer);
        }
        if (!proc.get_successful())
            throw new Error('orca CLI failed');
        const msg = JSON.parse(stdout);
        if (!msg.ok || !Array.isArray(msg.result?.agents))
            throw new Error('orca CLI returned no agents');
        return {agents: msg.result.agents, truncated: !!msg.result.truncated};
    }
}
