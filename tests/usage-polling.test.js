'use strict';
/** Runs the usage poller with stand-in agents that count their reads, under the display's rule for which agents to read. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createUsagePoller } = require('../src/features/usage-polling/index.js');
const { agentIdsToRead } = require('../src/features/usage-display/index.js');

function countingAgent(id) {
    const agent = {
        id,
        displayName: id,
        readCount: 0,
        readUsage: async () => {
            agent.readCount += 1;
            return { isOk: false, reason: 'not-connected' };
        },
    };
    return agent;
}

function createPoller(settings) {
    const agents = ['claude', 'codex', 'grok', 'antigravity'].map(countingAgent);
    const poller = createUsagePoller({
        agents,
        readSettings: () => settings,
        selectAgentIdsToRead: agentIdsToRead,
        readEnvironment: () => ({}),
        onChange: () => {},
    });
    const readCounts = () => Object.fromEntries(agents.map((agent) => [agent.id, agent.readCount]));
    return { poller, readCounts };
}

test('with dots checked, an agent without a checked dot is never read, even by a forced read', async () => {
    const settings = {
        agents: ['claude', 'codex', 'grok', 'antigravity'],
        checkedDotKeys: ['claude/session', 'claude/weekly', 'codex/session', 'grok/credits'],
        refreshIntervalSeconds: 60,
    };
    const { poller, readCounts } = createPoller(settings);
    await poller.readAll(true);
    assert.deepEqual(readCounts(), { claude: 1, codex: 1, grok: 1, antigravity: 0 });
    const { states, unreadAgents } = poller.getAgentStates();
    assert.deepEqual(states.map((state) => state.agent.id), ['claude', 'codex', 'grok']);
    assert.deepEqual(unreadAgents.map((agent) => agent.id), ['antigravity']);
});

test('with no dot checked, every enabled agent is read, once each and in settings order', async () => {
    const settings = { agents: ['grok', 'claude', 'grok'], checkedDotKeys: [], refreshIntervalSeconds: 60 };
    const { poller, readCounts } = createPoller(settings);
    await poller.readAll(true);
    assert.deepEqual(readCounts(), { claude: 1, codex: 0, grok: 1, antigravity: 0 });
    const { states, unreadAgents } = poller.getAgentStates();
    assert.deepEqual(states.map((state) => state.agent.id), ['grok', 'claude']);
    assert.deepEqual(unreadAgents, []);
});
