'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes, createHash } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const simulate = require('node-tivo/test/simulator');
const { createApp } = require('..');

const redirect = 'https://client.example/callback';
const oauth = {
    clientId: 'test-client', clientSecret: randomBytes(32).toString('hex'),
    username: 'test-user', password: randomBytes(24).toString('hex'),
    redirectUris: [redirect]
};
const credentials = {
    client_id: oauth.clientId, client_secret: oauth.clientSecret,
    username: oauth.username, password: oauth.password, grant_type: 'password'
};

async function setup(t, options = {}) {
    const box = await simulate();
    t.after(() => box.close());
    const config = {
        oauth: { ...oauth, allowPasswordGrant: true, ...options.oauth },
        tivos: [{ name: 'TV', ...box.config, commandDelay: 5, responseWait: 80 }]
    };
    const app = createApp(config, options.database || ':memory:');
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        app.locals.close();
    });
    const url = 'http://127.0.0.1:' + server.address().port;
    const call = (path, opts) => fetch(url + path, { redirect: 'manual', ...opts });
    const token = fields => call('/auth', { method: 'POST', body: new URLSearchParams(fields) });
    const api = (bearer, path, body) => call(path, {
        method: body ? 'POST' : 'GET', body: JSON.stringify(body),
        headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' }
    });
    return { box, call, token, api };
}

test('requires authentication and rejects disabled legacy grants', async t => {
    const { call, token, api } = await setup(t, { oauth: { allowPasswordGrant: false } });
    assert.equal((await call('/device/list')).status, 401);
    assert.equal((await api('invalid', '/devices')).status, 401);
    assert.equal((await token(credentials)).status, 400);
});

test('OAuth login and refresh rotation with persisted access tokens', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tivo-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const database = join(dir, 'test.sqlite');
    const { token, api } = await setup(t, { database });
    assert.equal((await token({ ...credentials, password: 'wrong' })).status, 400);
    const { access_token, refresh_token } = await (await token(credentials)).json();
    assert.ok(access_token && refresh_token);
    const second = await setup(t, { database });
    assert.equal((await second.api(access_token, '/devices')).status, 200);
    const fields = { client_id: oauth.clientId, client_secret: oauth.clientSecret,
        grant_type: 'refresh_token', refresh_token };
    const next = await (await token(fields)).json();
    assert.ok(next.access_token && next.refresh_token !== refresh_token);
    assert.equal((await token(fields)).status, 400);
    assert.equal((await api(access_token, '/device/list')).status, 401);
    assert.equal((await api(next.access_token, '/device/list')).status, 200);
});

test('authorization binds the exact redirect, state, one-time code and PKCE verifier', async t => {
    const { token, call } = await setup(t, { oauth: { allowPasswordGrant: false } });
    const verifier = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({
        client_id: oauth.clientId, response_type: 'code', state: 'test-state',
        redirect_uri: redirect, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url')
    });
    const path = '/auth/authorize?' + query;
    const page = await call(path);
    assert.equal(page.status, 200);
    const csrf = (await page.text()).match(/name="csrf" value="([^"]+)"/)[1];
    const body = new URLSearchParams({ username: oauth.username, password: oauth.password, csrf });
    assert.equal((await call(path, { method: 'POST', body })).status, 403);
    const response = await call(path, {
        method: 'POST', body, headers: { cookie: page.headers.get('set-cookie').split(';')[0] }
    });
    assert.equal(response.status, 302);
    const location = new URL(response.headers.get('location'));
    assert.equal(location.searchParams.get('state'), 'test-state');
    const fields = {
        client_id: oauth.clientId, client_secret: oauth.clientSecret, redirect_uri: redirect,
        grant_type: 'authorization_code', code: location.searchParams.get('code'), code_verifier: verifier
    };
    assert.ok((await (await token(fields)).json()).access_token);
    assert.equal((await token(fields)).status, 400);
    query.set('redirect_uri', 'https://other.example/');
    assert.equal((await call('/auth/authorize?' + query)).status, 400);
});

test('legacy IDs, both list paths, channel and idempotent power', async t => {
    const { api, token, box } = await setup(t);
    const { access_token } = await (await token(credentials)).json();
    const request = (path, body) => api(access_token, path, body);
    const devices = await (await request('/devices')).json();
    assert.deepEqual(devices, await (await request('/device/list')).json());
    assert.equal(devices[0].id, Buffer.from('0:TV').toString('base64'));
    const path = '/device/' + encodeURIComponent(devices[0].id);
    assert.equal((await request('/device/missing/state')).status, 404);
    assert.deepEqual(await (await request(path + '/channel')).json(), { channel: '101' });
    assert.equal((await request(path + '/channel', { channel: 202 })).status, 200);
    assert.deepEqual(await (await request(path + '/channel')).json(), { channel: '202' });
    for (const state of [false, false, true]) {
        assert.equal((await request(path + '/state', { state })).status, 200);
        assert.deepEqual(await (await request(path + '/state')).json(), { state });
    }
    assert.deepEqual(box.commands, ['SETCH 202', 'IRCODE STANDBY', 'IRCODE STANDBY']);
});

test('invalid requests never reach the device', async t => {
    const { api, token, box } = await setup(t);
    const { access_token } = await (await token(credentials)).json();
    const id = Buffer.from('0:TV').toString('base64');
    for (const channel of [null, undefined, [], '12\rIRCODE PLAY', -1, 0.1]) {
        assert.equal((await api(access_token, '/device/' + id + '/channel', { channel })).status, 400);
    }
    assert.equal((await api(access_token, '/device/' + id + '/state', { state: 'maybe' })).status, 400);
    assert.deepEqual(box.commands, []);
});

test('sample configuration parses and refuses placeholder credentials', () => {
    const example = require('../example-config.json');
    assert.throws(() => createApp(example, ':memory:'), /credentials/);
});

test('unavailable DVR returns a gateway error without exposing connection details', async t => {
    const { box, token, api } = await setup(t);
    const { access_token } = await (await token(credentials)).json();
    await box.close();
    const id = Buffer.from('0:TV').toString('base64');
    const response = await api(access_token, '/device/' + id + '/state');
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { result: 'failure', error: 'TiVo request failed' });
});

test('reject wrong client credentials and prevent reuse after configuration changes', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tivo-rotate-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const database = join(dir, 'test.sqlite');
    const { token } = await setup(t, { database });
    const bad = await token({ ...credentials, client_secret: 'wrong' });
    assert.ok([400, 401].includes(bad.status));
    const { access_token } = await (await token(credentials)).json();
    assert.ok(access_token);
    const changed = await setup(t, { database, oauth: { password: 'new-test-password' } });
    assert.equal((await changed.api(access_token, '/devices')).status, 401);
});

test('reject malformed JSON and non-local cleartext redirects', async t => {
    const { call } = await setup(t);
    const response = await call('/auth', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{'
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: 'invalid_request' });
    assert.throws(() => createApp({
        oauth: { ...oauth, redirectUris: ['http://other.example/auth'] }, tivos: []
    }, ':memory:'), /HTTPS/);
});
