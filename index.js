'use strict';

const express = require('express');
const OAuth = require('@node-oauth/oauth2-server');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const https = require('node:https');
const createModel = require('./oauthmodel');
const authRoutes = require('./routes/auth');
const deviceRoutes = require('./routes/devices');

function createApp(config, database = join(__dirname, 'grants.sqlite')) {
    const { oauth, tivos } = config;
    if (!oauth || [oauth.username, oauth.password, oauth.clientId, oauth.clientSecret]
        .some(value => typeof value !== 'string' || !value.trim() || value === 'GENERATE_ME') ||
        oauth.password === '12345') {
        throw new Error('Set OAuth credentials before starting');
    }
    if (!Array.isArray(oauth.redirectUris) || oauth.redirectUris.some(uri => {
        const url = new URL(uri);
        const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        return url.hash || url.username || url.password ||
            (url.protocol !== 'https:' && !(local && url.protocol === 'http:'));
    })) throw new Error('Use HTTPS or loopback OAuth redirects');

    const devices = deviceRoutes(tivos);
    const model = createModel(oauth, database);
    const app = express();
    app.locals.close = model.close;
    app.disable('x-powered-by');
    app.use((req, res, next) => {
        res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
        next();
    });
    app.use(express.json({ limit: '16kb' }));
    app.use(express.urlencoded({ extended: false, limit: '16kb' }));
    app.use(authRoutes(model, oauth));
    app.use(devices);
    app.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        const status = error.status >= 400 && error.status < 500 ? error.status : 500;
        const name = error instanceof OAuth.OAuthError && status < 500
            ? error.name : status === 500 ? 'server_error' : 'invalid_request';
        res.status(status).json({ error: name });
    });
    return app;
}

if (require.main === module) {
    const config = require('./config.json');
    const { host = '127.0.0.1', port = 3000, ssl } = config;
    if (!ssl && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
        throw new Error('Configure TLS before binding outside loopback');
    }
    const app = createApp(config);
    const server = ssl ? https.createServer({
        key: readFileSync(ssl.key), cert: readFileSync(ssl.cert), passphrase: ssl.passphrase
    }, app).listen(port, host) : app.listen(port, host);
    server.on('close', app.locals.close);
    for (const signal of ['SIGTERM', 'SIGINT']) {
        process.once(signal, () => server.close());
    }
}

module.exports = { createApp };
