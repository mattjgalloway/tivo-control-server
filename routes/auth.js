'use strict';

const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Router } = require('express');
const { rateLimit } = require('express-rate-limit');
const OAuth = require('@node-oauth/oauth2-server');

const page = readFileSync(join(__dirname, '../views/authorize.html'), 'utf8');

function request(req, body = req.body) {
    return new OAuth.Request({ headers: req.headers, method: req.method, query: req.query, body });
}

module.exports = function authRoutes(model, config) {
    const router = Router();
    const oauth = new OAuth({ model, allowBearerTokensInQueryString: false });
    router.use('/auth', rateLimit({ windowMs: 60000, limit: 30, skipSuccessfulRequests: true }));

    router.post('/auth', async (req, res) => {
        const response = new OAuth.Response();
        await oauth.token(request(req), response);
        res.set(response.headers).status(response.status).json(response.body);
    });

    router.route('/auth/authorize')
        .all((req, res, next) => {
            const query = req.query;
            if (query.client_id !== config.clientId || query.response_type !== 'code' ||
                !config.redirectUris.includes(query.redirect_uri) ||
                typeof query.state !== 'string' || !query.state ||
                (query.code_challenge && query.code_challenge_method !== 'S256')) {
                return res.status(400).json({ error: 'invalid_request' });
            }
            next();
        })
        .get((req, res) => {
            const csrf = randomBytes(32).toString('hex');
            res.cookie('tivo_csrf', csrf, {
                httpOnly: true, secure: req.secure, sameSite: 'strict',
                path: '/auth/authorize', maxAge: 300000
            });
            res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
            res.type('html').send(page.replace('{{csrf}}', csrf));
        })
        .post(async (req, res) => {
            const { csrf, username, password } = req.body || {};
            if (typeof csrf !== 'string' || !/^[a-f0-9]{64}$/.test(csrf) ||
                !req.get('cookie')?.split(/;\s*/).includes('tivo_csrf=' + csrf)) {
                return res.sendStatus(403);
            }
            const user = model.getUser(username, password);
            if (!user) return res.sendStatus(401);
            const response = new OAuth.Response();
            await oauth.authorize(request(req, {}), response, {
                authenticateHandler: { handle: () => user }
            });
            res.clearCookie('tivo_csrf', { path: '/auth/authorize' });
            res.set(response.headers).status(response.status).end();
        });

    router.use(async (req, res, next) => {
        if (!req.get('authorization')) {
            return res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'invalid_token' });
        }
        await oauth.authenticate(request(req), new OAuth.Response());
        next();
    });
    return router;
};
