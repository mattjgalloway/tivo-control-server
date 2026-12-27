'use strict';

const { DatabaseSync } = require('node:sqlite');
const { createHmac, timingSafeEqual } = require('node:crypto');

function matches(value, expected) {
    if (typeof value !== 'string') return false;
    const actual = Buffer.from(value);
    const wanted = Buffer.from(expected);
    return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

// One local account and one confidential OAuth client. Changing the configured
// credentials invalidates old grants. Only keyed digests are stored on disk.
module.exports = function createModel(config, filename) {
    const db = new DatabaseSync(filename);
    db.exec(`
        CREATE TABLE IF NOT EXISTS tokens (
            access TEXT PRIMARY KEY, accessExpiry INTEGER NOT NULL,
            refresh TEXT UNIQUE, refreshExpiry INTEGER
        );
        CREATE TABLE IF NOT EXISTS codes (
            id TEXT PRIMARY KEY, expiry INTEGER NOT NULL, redirect TEXT NOT NULL,
            challenge TEXT, method TEXT
        );
    `);
    const grants = ['authorization_code', 'refresh_token'];
    if (config.allowPasswordGrant === true) grants.push('password');
    const client = { id: config.clientId, grants, redirectUris: config.redirectUris };
    const user = { username: config.username };
    const digest = value => createHmac('sha256', config.clientSecret)
        .update(JSON.stringify([config.clientId, config.username, config.password, value]))
        .digest('hex');

    return {
        close: () => db.close(),
        getClient(id, secret) {
            if (id !== client.id) return false;
            // The authorization endpoint looks up the client with a null secret.
            return secret === null || matches(secret, config.clientSecret) ? client : false;
        },
        getUser(name, password) {
            return name === user.username && matches(password, config.password) ? user : false;
        },
        saveToken(token) {
            db.prepare('DELETE FROM tokens WHERE coalesce(refreshExpiry, accessExpiry) <= ?').run(Date.now());
            db.prepare('INSERT INTO tokens VALUES (?, ?, ?, ?)').run(
                digest(token.accessToken), token.accessTokenExpiresAt.getTime(),
                token.refreshToken ? digest(token.refreshToken) : null,
                token.refreshTokenExpiresAt?.getTime() ?? null);
            return { ...token, client, user };
        },
        getAccessToken(accessToken) {
            const row = db.prepare('SELECT accessExpiry FROM tokens WHERE access = ?').get(digest(accessToken));
            return row && { accessToken, accessTokenExpiresAt: new Date(row.accessExpiry), client, user };
        },
        getRefreshToken(refreshToken) {
            const row = db.prepare('SELECT refreshExpiry FROM tokens WHERE refresh = ?').get(digest(refreshToken));
            return row && { refreshToken, refreshTokenExpiresAt: new Date(row.refreshExpiry), client, user };
        },
        revokeToken(token) {
            return db.prepare('DELETE FROM tokens WHERE refresh = ?').run(digest(token.refreshToken)).changes === 1;
        },
        saveAuthorizationCode(code) {
            db.prepare('DELETE FROM codes WHERE expiry <= ?').run(Date.now());
            db.prepare('INSERT INTO codes VALUES (?, ?, ?, ?, ?)').run(
                digest(code.authorizationCode), code.expiresAt.getTime(), code.redirectUri,
                code.codeChallenge ?? null, code.codeChallengeMethod ?? null);
            return { ...code, client, user };
        },
        getAuthorizationCode(authorizationCode) {
            const row = db.prepare('SELECT * FROM codes WHERE id = ?').get(digest(authorizationCode));
            return row && {
                authorizationCode, expiresAt: new Date(row.expiry), redirectUri: row.redirect,
                codeChallenge: row.challenge, codeChallengeMethod: row.method, client, user
            };
        },
        revokeAuthorizationCode(code) {
            return db.prepare('DELETE FROM codes WHERE id = ?').run(digest(code.authorizationCode)).changes === 1;
        }
    };
};
