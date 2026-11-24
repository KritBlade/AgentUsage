'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { isSignInRequest, parseAntigravityQuota, quotaFailureText, quotaProcessOptions } = require('../src/features/antigravity-usage/antigravity-usage-core.js');

/** `agy -p /quota --output-format json` on 2026-11-17 at 20:39 UTC, with the descriptions trimmed. */
const LIVE_OUTPUT = JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response: 'Gemini Models\tWeekly Limit Remaining\t98%\t2026-11-24T18:47:55Z\n',
    duration_seconds: 0,
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    command: {
        name: 'usage',
        data: {
            groups: [
                {
                    name: 'Gemini Models',
                    buckets: [
                        { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9803217053413391, reset_time: '2026-11-24T18:47:55Z' },
                        { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.9212868213653564, reset_time: '2026-11-17T23:47:55Z' },
                    ],
                },
                {
                    name: 'Claude and GPT models',
                    buckets: [
                        { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-24T20:39:15Z' },
                        { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '2026-11-18T01:39:15Z' },
                    ],
                },
            ],
        },
    },
});

test('the 2026-11-17 output gives four windows, 5h before weekly in each group', () => {
    const { snapshot, droppedBuckets } = parseAntigravityQuota(LIVE_OUTPUT, new Date('2026-11-17T20:39:00Z'));
    assert.equal(snapshot.agentId, 'antigravity');
    assert.deepEqual(
        snapshot.windows.map((window) => [window.id, window.label, Math.round(window.usedPercent)]),
        [
            ['gemini-5h', 'Gemini 5h', 8],
            ['gemini-weekly', 'Gemini Weekly', 2],
            ['3p-5h', 'Claude and GPT 5h', 0],
            ['3p-weekly', 'Claude and GPT Weekly', 0],
        ],
    );
    assert.equal(snapshot.windows[0].resetsAt.toISOString(), '2026-11-17T23:47:55.000Z');
    assert.deepEqual(droppedBuckets, []);
});

test('a compact label puts brand icons in place of the group\'s model names', () => {
    const output = JSON.stringify({
        status: 'SUCCESS',
        command: {
            data: {
                groups: [
                    { name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 1, reset_time: '2026-11-19T14:52:59Z' }] },
                    { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-26T09:52:59Z' }] },
                    { name: 'Gemini 4 Argon', buckets: [{ id: 'gemini-argon-wtu-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-26T09:52:59Z' }] },
                    { name: 'Other models', buckets: [{ id: 'other-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '2026-11-26T09:52:59Z' }] },
                ],
            },
        },
    });
    assert.deepEqual(
        parseAntigravityQuota(output, new Date()).snapshot.windows.map((window) => [window.label, window.compactLabel]),
        [
            ['Gemini 5h', '$(google-gemini) 5h'],
            ['Claude and GPT Weekly', '$(claude)$(openai) Weekly'],
            ['Gemini 4 Argon Weekly', '$(google-gemini) 4 Argon Weekly'],
            ['Other Weekly', undefined],
        ],
    );
});

test('output that is not JSON is a problem quoting its first line', () => {
    const { problem } = parseAntigravityQuota('You are not logged into Antigravity.\nRun agy to sign in.', new Date());
    assert.match(problem, /^agy printed no JSON \(SyntaxError\): You are not logged into Antigravity\.$/);
});

test('a status other than SUCCESS is a problem in agy\'s own words', () => {
    const { problem } = parseAntigravityQuota(JSON.stringify({ status: 'ERROR', response: 'Sign in required' }), new Date());
    assert.equal(problem, 'agy: Sign in required');
    assert.equal(parseAntigravityQuota(JSON.stringify({ status: 'ERROR' }), new Date()).problem, 'agy: status ERROR');
    assert.equal(parseAntigravityQuota(JSON.stringify({ status: 'ERROR', response: '', error: '/quota failed' }), new Date()).problem, 'agy: /quota failed');
});

/** A failed `agy -p /quota --output-format json` on 2026-11-23, with the network broken for it; the message trimmed. */
const FAILED_STDOUT = JSON.stringify({
    conversation_id: '',
    status: 'ERROR',
    response: '',
    error: '/quota failed: retrieving quota summary: failed to get load code assist response: lookup agentusage-test.invalid: no such host',
    finished_reason: 'error',
});
const FAILED_STDERR =
    'error: /quota failed: retrieving quota summary: failed to get load code assist response: lookup agentusage-test.invalid: no such host\r\n\r\n' +
    '8:W1123 19:15:56.143343      38 cache.go:157] Cache(loadCodeAssistResponse): Singleflight refresh failed\r\n';

test("a failed run is told in the error of agy's JSON answer", () => {
    assert.equal(
        quotaFailureText(FAILED_STDOUT, FAILED_STDERR),
        '/quota failed: retrieving quota summary: failed to get load code assist response: lookup agentusage-test.invalid: no such host',
    );
});

test('a failed run without a JSON answer is told in the first line of its error output', () => {
    assert.equal(quotaFailureText('', 'Print mode: not logged in and no controlling terminal\r\nmore\r\n'), 'Print mode: not logged in and no controlling terminal');
    assert.equal(quotaFailureText(JSON.stringify({ status: 'ERROR', error: ' ' }), 'error: no answer\n'), 'error: no answer');
    assert.equal(quotaFailureText('', ''), '');
});

test('the quota read runs agy hidden, in the home folder, with its auto-update off', () => {
    const given = { PATH: '/Users/someone/.local/bin:/usr/bin:/bin', AGY_CLI_DISABLE_AUTO_UPDATE: 'false' };
    const options = quotaProcessOptions({ homedir: '/Users/someone', environmentVariables: given, platform: 'darwin' });
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(options.cwd, '/Users/someone');
    assert.deepEqual(options.env, { PATH: '/Users/someone/.local/bin:/usr/bin:/bin', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
    assert.equal(given.AGY_CLI_DISABLE_AUTO_UPDATE, 'false');
});

test("on Windows agy's PATH leaves out the system folders that hold rundll32, and keeps every other folder", () => {
    const given = {
        Path: 'C:\\Users\\someone\\AppData\\Local\\agy\\bin;C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\WINDOWS\\System32\\Wbem;C:\\Windows\\SysWOW64\\;D:\\Program Files\\Git\\cmd',
        SystemRoot: 'C:\\WINDOWS',
    };
    const options = quotaProcessOptions({ homedir: 'C:\\Users\\someone', environmentVariables: given, platform: 'win32' });
    assert.equal(options.env.Path, 'C:\\Users\\someone\\AppData\\Local\\agy\\bin;C:\\WINDOWS;C:\\WINDOWS\\System32\\Wbem;D:\\Program Files\\Git\\cmd');
    assert.equal(options.env.PATH, undefined);
    assert.equal(options.env.SystemRoot, 'C:\\WINDOWS');
    assert.match(given.Path, /system32;/);
});

test('a sign-in request is seen on the error output, whether agy waits for it or refuses the read', () => {
    assert.equal(isSignInRequest('Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?access_type=offline\n'), true);
    assert.equal(isSignInRequest("Error: authentication required. Run 'agy' to log in.\nerror: authentication failed or timed out\n"), true);
    assert.equal(isSignInRequest(FAILED_STDERR), false);
});

test("a failed run's error output is told without agy's log lines", () => {
    const stderr =
        'ERROR: logging before google.Init: E1124 10:53:41.855601       1 main.go:784] Failed to redirect output for CLI: creating log file directory: mkdir \\\\.\\nul: The system cannot find the path specified.\r\n' +
        '8:W1123 19:15:56.143343      38 cache.go:157] Cache(userInfo): Singleflight refresh failed\r\n' +
        'error: /quota failed: retrieving quota summary\r\n';
    assert.equal(quotaFailureText('', stderr), 'error: /quota failed: retrieving quota summary');
    assert.equal(quotaFailureText('', 'E1124 10:53:41.855601       1 main.go:784] only a log line\n'), '');
});

test('a bucket without a remaining fraction is dropped and named', () => {
    const output = JSON.stringify({
        status: 'SUCCESS',
        command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h' }] }] } },
    });
    const { snapshot, droppedBuckets } = parseAntigravityQuota(output, new Date());
    assert.deepEqual(snapshot.windows, []);
    assert.deepEqual(droppedBuckets, ['gemini-5h']);
});

test('an answer without groups is a problem', () => {
    assert.equal(parseAntigravityQuota(JSON.stringify({ status: 'SUCCESS', command: {} }), new Date()).problem, 'agy answered without quota groups');
});
