import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import System from 'system';

import {UsageError, fetchTodayTokens, formatTokens} from '../usageClient.js';

const DIR = GLib.get_user_config_dir();
if (!DIR.startsWith(GLib.get_tmp_dir())) {
    printerr('run via test/run.sh: XDG_CONFIG_HOME must be a temp dir');
    System.exit(2);
}
const ARGS_FILE = GLib.build_filenamev([DIR, 'args']);
const PID_FILE = GLib.build_filenamev([DIR, 'pid']);
const DAY = '20261127';
let scripts = 0;

function fake(body) {
    const path = GLib.build_filenamev([DIR, `ccusage-${++scripts}`]);
    GLib.file_set_contents(path, `#!/bin/sh\n${body}\n`);
    GLib.spawn_command_line_sync(`chmod 700 ${path}`);
    return path;
}

function json(obj) {
    return fake(`cat <<'EOF'\n${JSON.stringify(obj)}\nEOF`);
}

function assert(cond, msg) {
    if (!cond)
        throw new Error(msg);
}

async function rejects(promise, cls, pattern) {
    try {
        await promise;
    } catch (e) {
        assert(e instanceof cls, `expected ${cls.name}, got ${e.constructor.name}: ${e.message}`);
        assert(!pattern || pattern.test(e.message), `unexpected message: ${e.message}`);
        return e;
    }
    throw new Error(`expected ${cls.name}, but it resolved`);
}

function sleepMs(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

function readFile(path) {
    try {
        return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    } catch {
        return null;
    }
}

async function waitFor(check, ms) {
    for (let waited = 0; waited < ms; waited += 20) {
        const value = check();
        if (value)
            return value;
        await sleepMs(20);
    }
    return check();
}

const fetch = (binary, extra = {}) =>
    fetchTodayTokens(new Gio.Cancellable(), {binary, day: DAY, ...extra});

const tests = {
    async 'reads totals.totalTokens with offline, telemetry-free args'() {
        const bin = fake(`printf '%s\\n' "$@" "$CCUSAGE_TELEMETRY_DISABLED" "$DO_NOT_TRACK" > ${ARGS_FILE}
echo '{"daily":[{"period":"2026-11-27","totalTokens":80866627}],"totals":{"totalTokens":80866627}}'`);
        const result = await fetch(bin);
        assert(result.tokens === 80866627 && result.day === DAY, `got ${JSON.stringify(result)}`);
        const [, raw] = GLib.file_get_contents(ARGS_FILE);
        const args = new TextDecoder().decode(raw).trim().split('\n');
        assert(JSON.stringify(args) === JSON.stringify(
            ['daily', '--json', '--offline', '--since', DAY, '--until', DAY, '1', '1']), `args ${args}`);
    },

    async 'empty day is zero'() {
        const result = await fetch(json({daily: [], totals: {totalTokens: 0}}));
        assert(result.tokens === 0, `got ${result.tokens}`);
    },

    async 'non-zero exit'() {
        await rejects(fetch(fake('echo "{}"; exit 2')), UsageError, /status 2/);
    },

    async 'non-JSON output'() {
        await rejects(fetch(fake('echo "No usage data found"')), UsageError, /non-JSON/);
    },

    async 'missing totals'() {
        await rejects(fetch(json({daily: []})), UsageError, /totalTokens/);
    },

    async 'missing binary'() {
        await rejects(fetch(null), UsageError, /not found/);
    },

    async 'hung process is killed after the timeout'() {
        const started = GLib.get_monotonic_time();
        await rejects(fetch(fake('exec sleep 10'), {timeoutS: 1}), UsageError, /timed out/);
        assert(GLib.get_monotonic_time() - started < 5e6, 'took too long');
    },

    async 'cancellation rejects with CANCELLED and kills the process'() {
        const cancellable = new Gio.Cancellable();
        const p = fetchTodayTokens(cancellable, {binary: fake(`echo $$ > ${PID_FILE}; exec sleep 10`), day: DAY});
        const pid = (await waitFor(() => readFile(PID_FILE), 2000))?.trim();
        assert(pid, 'fake ccusage never started');
        cancellable.cancel();
        const e = await rejects(p, GLib.Error);
        assert(e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED), 'cancelled');
        const gone = await waitFor(() => {
            const stat = readFile(`/proc/${pid}/stat`);
            return stat === null || stat.split(') ')[1]?.startsWith('Z');
        }, 1000);
        assert(gone, `process ${pid} still running after cancel`);
    },

    async 'formatTokens'() {
        const cases = [
            [0, '0'], [999, '999'], [999.5, '1.00K'], [1234, '1.23K'], [41234, '41.2K'],
            [999499, '999K'], [999500, '1.00M'], [9996000, '10.0M'], [80866627, '80.9M'],
            [99960000, '100M'], [1.5e9, '1.50B'],
        ];
        for (const [n, want] of cases)
            assert(formatTokens(n) === want, `formatTokens(${n}) = ${formatTokens(n)}, want ${want}`);
    },
};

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
})().finally(() => loop.quit());
loop.run();
print(failed ? `${failed} failed` : 'all passed');
System.exit(failed ? 1 : 0);
