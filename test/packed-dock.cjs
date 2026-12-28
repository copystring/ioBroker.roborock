// Run from the unpacked adapter directory with node -r tsx/cjs /path/to/packed-dock.cjs.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const load = createRequire(path.join(process.cwd(), 'package.json'));
assert.equal(load('./package.json').name, 'iobroker.roborock');
// Map rendering is unrelated to command registration. No native bindings required.
const canvas = load.resolve('@napi-rs/canvas');
require.cache[canvas] = { loaded: true, exports: {} };
load('./src/lib/features/vacuum/index.ts');
const { BaseDeviceFeatures } = load('./src/lib/features/baseDeviceFeatures.ts');

for (const [model, protocol] of [['a288', 'L01'], ['a187', '1.0']]) {
    test(`packed ${model} registers dock buttons and sends explicit dryer states`, () => checkDock(model, protocol));
}

async function checkDock(model, protocol) {
    const Model = BaseDeviceFeatures.getRegisteredModelClass(`roborock.vacuum.${model}`);
    assert.equal(typeof Model, 'function');
    const states = new Set();
    const errors = [];
    const noop = () => {};
    const log = { debug: noop, info: noop, silly: noop, warn: noop, error: msg => errors.push(msg) };
    const adapter = {
        config: {}, translations: {}, log, http_api: {}, setState: noop, getStateAsync: noop, getObjectAsync: noop,
        translationManager: { get: (key, fallback) => fallback ?? key },
        errorMessage: String,
        rLog: (_area, _id, level, _protocol, _meta, message) => {
            if (level === 'Error') errors.push(message);
        },
    };
    const handler = new Model({ adapter, log, config: adapter.config, http_api: adapter.http_api,
        ensureState: async id => { states.add(id); }, ensureFolder: async () => {}, setFolderNotExistsAsync: async () => {},
    }, 'fixture');
    handler.protocolVersion = protocol;
    await handler.initialize(false);
    assert.deepEqual(errors, []);
    const spec = key => handler.getCommandSpec('commands', key);
    assert.ok(spec('app_start'));
    assert.equal(spec('unknown_command'), undefined);
    const buttons = ['app_start_collect_dust', 'app_start_mop_drying', 'app_stop_mop_drying',
        'app_start_wash', 'app_stop_wash'];
    assert.deepEqual(buttons.filter(key => spec(key)?.role !== 'button' || spec(key)?.type !== 'boolean'
        || !states.has(`Devices.fixture.commands.${key}`)), [], 'Missing dock buttons in npm artifact');

    // The existing ioBroker buttons must send numeric dryer states, not toggle blindly.
    const { requestsHandler } = load('./src/lib/requestsHandler.ts');
    const sent = [];
    const transport = {
        adapter,
        sendRequest: async (_, method, params) => { sent.push({ method, params }); },
        _processResult: noop,
    };
    for (const button of ['app_start_mop_drying', 'app_stop_mop_drying']) {
        await requestsHandler.prototype.command.call(transport, handler, 'fixture', button, true);
    }
    assert.deepEqual(sent, [
        { method: 'app_set_dryer_status', params: { status: 1 } },
        { method: 'app_set_dryer_status', params: { status: 0 } },
    ]);
}
